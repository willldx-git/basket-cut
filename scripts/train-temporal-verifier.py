#!/usr/bin/env python3
import hashlib
import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image
import onnx
from onnx import TensorProto, helper, numpy_helper

ROOT = Path(__file__).resolve().parents[1]
DATASET = ROOT / "artifacts" / "temporal-dataset"
MODEL_DIR = ROOT / "electron" / "vision" / "models"
MODEL_PATH = MODEL_DIR / "goal-temporal-motion.onnx"
METADATA_PATH = MODEL_DIR / "goal-temporal-motion.json"
FEATURE_VERSION = "motion-grid-v1"
SEED = 20260825


def spatial_pool(values):
    return values.reshape(4, 4, 4, 4).mean(axis=(1, 3))


def feature_vector(sequence_directory):
    frame_paths = sorted(sequence_directory.glob("frame-*.jpg"))
    if len(frame_paths) != 24:
        raise ValueError(f"{sequence_directory} 应包含 24 帧，实际为 {len(frame_paths)}")
    frames = []
    for frame_path in frame_paths:
        gray = np.asarray(Image.open(frame_path).convert("L"), dtype=np.float32) / 255.0
        if gray.shape != (224, 224):
            raise ValueError(f"{frame_path} 尺寸应为 224×224，实际为 {gray.shape}")
        frames.append(gray.reshape(16, 14, 16, 14).mean(axis=(1, 3)))
    frames = np.stack(frames)
    differences = frames[1:] - frames[:-1]
    features = []
    coordinates = (np.arange(16, dtype=np.float32) + 0.5) / 8.0 - 1.0
    x_grid, y_grid = np.meshgrid(coordinates, coordinates)
    for indexes in np.array_split(np.arange(23), 4):
        signed = differences[indexes].mean(axis=0)
        motion = np.abs(differences[indexes]).mean(axis=0)
        features.extend(spatial_pool(motion).reshape(-1))
        features.extend(spatial_pool(signed).reshape(-1))
        total = float(motion.sum())
        features.append(float((motion * x_grid).sum() / max(total, 1e-8)))
        features.append(float((motion * y_grid).sum() / max(total, 1e-8)))
        features.append(float(motion.mean()))
    features.extend(np.abs(differences).mean(axis=(1, 2)))
    return np.asarray(features, dtype=np.float32)


def load_rows(manifest, allowed_splits=None):
    rows = []
    for sample in manifest["samples"]:
        if allowed_splits is not None and sample["split"] not in allowed_splits:
            continue
        rows.append({
            "id": sample["id"],
            "videoId": sample["videoId"],
            "split": sample["split"],
            "label": int(sample["label"]),
            "features": feature_vector(DATASET / sample["sequencePath"]),
        })
    return rows


def fit_logistic(rows, l2, iterations=3500, learning_rate=0.04):
    matrix = np.stack([row["features"] for row in rows]).astype(np.float64)
    labels = np.asarray([row["label"] for row in rows], dtype=np.float64)
    means = matrix.mean(axis=0)
    scales = matrix.std(axis=0)
    scales[scales < 1e-7] = 1.0
    values = (matrix - means) / scales
    positives = max(1, int(labels.sum()))
    negatives = max(1, len(labels) - positives)
    class_weights = np.where(labels == 1, len(labels) / (2 * positives), len(labels) / (2 * negatives))
    weights = np.zeros(values.shape[1], dtype=np.float64)
    bias = 0.0
    for _ in range(iterations):
        logits = np.clip(values @ weights + bias, -30, 30)
        probabilities = 1.0 / (1.0 + np.exp(-logits))
        errors = (probabilities - labels) * class_weights
        weight_gradient = values.T @ errors / len(labels) + l2 * weights
        bias_gradient = errors.mean()
        weights -= learning_rate * weight_gradient
        bias -= learning_rate * bias_gradient
    return {"means": means, "scales": scales, "weights": weights, "bias": bias}


def predict(model, rows):
    if not rows:
        return np.asarray([], dtype=np.float64)
    matrix = np.stack([row["features"] for row in rows]).astype(np.float64)
    values = (matrix - model["means"]) / model["scales"]
    logits = np.clip(values @ model["weights"] + model["bias"], -30, 30)
    return 1.0 / (1.0 + np.exp(-logits))


def metrics(rows, probabilities, threshold):
    labels = np.asarray([row["label"] for row in rows], dtype=np.int64)
    predicted = probabilities >= threshold
    true_positive = int(np.sum(predicted & (labels == 1)))
    false_positive = int(np.sum(predicted & (labels == 0)))
    false_negative = int(np.sum((~predicted) & (labels == 1)))
    true_negative = int(np.sum((~predicted) & (labels == 0)))
    recall = true_positive / max(1, true_positive + false_negative)
    precision = true_positive / max(1, true_positive + false_positive)
    return {
        "truePositive": true_positive,
        "falsePositive": false_positive,
        "falseNegative": false_negative,
        "trueNegative": true_negative,
        "recall": recall,
        "precision": precision,
        "f1": 2 * recall * precision / max(1e-12, recall + precision),
        "accuracy": (true_positive + true_negative) / max(1, len(rows)),
    }


def rounded_metrics(result):
    return {key: round(value, 6) if isinstance(value, float) else value for key, value in result.items()}


def select_hyperparameters(training_rows):
    candidates = []
    video_ids = sorted({row["videoId"] for row in training_rows})
    # 固定使用强正则化，只在训练来源之间留一视频交叉验证，避免根据验证/测试视频挑选参数。
    for l2 in [3.0]:
        held_out_rows = []
        held_out_probabilities = []
        for video_id in video_ids:
            fit_rows = [row for row in training_rows if row["videoId"] != video_id]
            validation_rows = [row for row in training_rows if row["videoId"] == video_id]
            model = fit_logistic(fit_rows, l2)
            held_out_rows.extend(validation_rows)
            held_out_probabilities.extend(predict(model, validation_rows))
        probabilities = np.asarray(held_out_probabilities)
        for threshold in [0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75]:
            result = metrics(held_out_rows, probabilities, threshold)
            candidates.append({"l2": l2, "threshold": threshold, "metrics": result})
    recall_safe = [item for item in candidates if item["metrics"]["recall"] >= 0.95]
    if not recall_safe:
        return max(candidates, key=lambda item: (item["metrics"]["recall"], item["metrics"]["precision"]))
    return max(recall_safe, key=lambda item: (item["threshold"], item["metrics"]["precision"]))


def export_onnx(model, feature_count):
    input_info = helper.make_tensor_value_info("features", TensorProto.FLOAT, [None, feature_count])
    output_info = helper.make_tensor_value_info("score", TensorProto.FLOAT, [None, 1])
    initializers = [
        numpy_helper.from_array(model["means"].astype(np.float32).reshape(1, -1), name="means"),
        numpy_helper.from_array(model["scales"].astype(np.float32).reshape(1, -1), name="scales"),
        numpy_helper.from_array(model["weights"].astype(np.float32).reshape(-1, 1), name="weights"),
        numpy_helper.from_array(np.asarray([model["bias"]], dtype=np.float32), name="bias"),
    ]
    nodes = [
        helper.make_node("Sub", ["features", "means"], ["centered"]),
        helper.make_node("Div", ["centered", "scales"], ["normalized"]),
        helper.make_node("MatMul", ["normalized", "weights"], ["linear"]),
        helper.make_node("Add", ["linear", "bias"], ["logits"]),
        helper.make_node("Sigmoid", ["logits"], ["score"]),
    ]
    graph = helper.make_graph(nodes, "BasketCutTemporalMotion", [input_info], [output_info], initializers)
    model_proto = helper.make_model(graph, producer_name="BasketCut", opset_imports=[helper.make_opsetid("", 17)])
    model_proto.ir_version = 10
    onnx.checker.check_model(model_proto)
    onnx.save(model_proto, MODEL_PATH)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--training-only", action="store_true", help="只读取训练来源并报告交叉验证，不写模型")
    args = parser.parse_args()
    manifest_path = DATASET / "manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError("缺少时序数据集，请先运行 npm run dataset:temporal")
    manifest = json.loads(manifest_path.read_text("utf8"))
    rows = load_rows(manifest, {"train"} if args.training_only else None)
    training_rows = [row for row in rows if row["split"] == "train"]
    selected = select_hyperparameters(training_rows)
    if args.training_only:
        print(json.dumps({
            "featureVersion": FEATURE_VERSION,
            "featureCount": len(training_rows[0]["features"]),
            "trainVideos": sorted({row["videoId"] for row in training_rows}),
            "trainSamples": len(training_rows),
            "selectedL2": selected["l2"],
            "selectedThreshold": selected["threshold"],
            "trainingVideoCrossValidation": rounded_metrics(selected["metrics"]),
            "validationOrTestRead": False,
        }, ensure_ascii=False, indent=2))
        return
    validation_rows = [row for row in rows if row["split"] == "validation"]
    test_rows = [row for row in rows if row["split"] == "test"]
    model = fit_logistic(training_rows, selected["l2"])
    training_probabilities = predict(model, training_rows)
    validation_probabilities = predict(model, validation_rows)
    test_probabilities = predict(model, test_rows)
    feature_count = len(training_rows[0]["features"])
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    export_onnx(model, feature_count)
    sample_ids = "\n".join(sorted(row["id"] for row in rows)).encode("utf8")
    parity_row = validation_rows[0]
    parity_score = float(predict(model, [parity_row])[0])
    metadata = {
        "schemaVersion": 1,
        "modelType": "visual-temporal-motion-logistic",
        "modelVersion": "1.1.0",
        "activation": "shadow",
        "featureVersion": FEATURE_VERSION,
        "featureCount": feature_count,
        "input": {"name": "features", "shape": [None, feature_count], "dtype": "float32"},
        "output": {"name": "score", "shape": [None, 1], "meaning": "goal_probability"},
        "threshold": selected["threshold"],
        "hyperparameters": {"l2": selected["l2"], "iterations": 3500, "learningRate": 0.04, "selection": "fixed-strong-regularization-and-leave-one-training-video-out-recall-guardrail"},
        "dataset": {
            "manifestGeneratedAt": manifest["generatedAt"],
            "sampleIdSha256": hashlib.sha256(sample_ids).hexdigest(),
            "trainVideos": sorted({row["videoId"] for row in training_rows}),
            "validationVideos": sorted({row["videoId"] for row in validation_rows}),
            "testVideos": sorted({row["videoId"] for row in test_rows}),
            "trainSamples": len(training_rows),
            "validationSamples": len(validation_rows),
            "testSamples": len(test_rows),
        },
        "metrics": {
            "trainingVideoCrossValidation": rounded_metrics(selected["metrics"]),
            "training": rounded_metrics(metrics(training_rows, training_probabilities, selected["threshold"])),
            "validation": rounded_metrics(metrics(validation_rows, validation_probabilities, selected["threshold"])),
            "positiveOnlyTest": {**rounded_metrics(metrics(test_rows, test_probabilities, selected["threshold"])), "precisionMeaningful": False},
        },
        "parityFixture": {
            "sampleId": parity_row["id"],
            "features": [round(float(value), 8) for value in parity_row["features"]],
            "score": round(parity_score, 8),
        },
        "limitations": [
            "62 分钟人工复核只覆盖算法已产生的候选，不包含全片漏检进球",
            "训练来源和场馆多样性仍然不足",
            "4～6 号独立测试只有正样本，不能据此验证精确率",
            "影子模式只记录分数，不参与候选过滤",
        ],
    }
    METADATA_PATH.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", "utf8")
    print(f"模型已写入 {MODEL_PATH.relative_to(ROOT)}（{MODEL_PATH.stat().st_size} bytes）")
    print(f"特征：{feature_count}，L2：{selected['l2']}，阈值：{selected['threshold']}")
    for name, result in metadata["metrics"].items():
        print(f"{name}: 召回率 {result['recall'] * 100:.1f}%，精确率 {result['precision'] * 100:.1f}%，F1 {result['f1'] * 100:.1f}%")


if __name__ == "__main__":
    main()
