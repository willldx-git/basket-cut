#!/usr/bin/env python3
import argparse
import hashlib
import json
import runpy
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

ROOT = Path(__file__).resolve().parents[1]
DATASET = ROOT / "artifacts" / "temporal-dataset"
FUSION_MANIFEST = ROOT / "artifacts" / "candidate-fusion-dataset" / "manifest.json"
MODEL_DIR = ROOT / "electron" / "vision" / "models"
MODEL_PATH = MODEL_DIR / "goal-candidate-fusion.onnx"
METADATA_PATH = MODEL_DIR / "goal-candidate-fusion.json"
EVENT_FEATURE_NAMES = [
    "confidence", "crossingDuration", "downwardDistance", "crossingXRatio", "crossingYRatio",
    "aboveHeightRatio", "belowDepthRatio", "horizontalTravel", "verticalToHorizontalRatio",
    "crossingFrameCount", "maximumFrameGap",
]

temporal = runpy.run_path(str(ROOT / "scripts" / "train-temporal-verifier.py"))
visual_feature_vector = temporal["feature_vector"]
fit_logistic = temporal["fit_logistic"]
predict = temporal["predict"]
metrics = temporal["metrics"]
rounded_metrics = temporal["rounded_metrics"]


def event_feature_vector(event):
    values = []
    for name in EVENT_FEATURE_NAMES:
        value = float(event.get(name, 0) or 0)
        values.append(float(np.log1p(max(0, value))) if name == "verticalToHorizontalRatio" else value)
    return np.asarray(values, dtype=np.float32)


def load_rows(manifest, allowed_splits=None):
    rows = []
    for row in manifest["rows"]:
        if allowed_splits is not None and row["split"] not in allowed_splits:
            continue
        visual = visual_feature_vector(DATASET / row["sequencePath"])
        features = np.concatenate([visual, event_feature_vector(row["eventFeatures"])]).astype(np.float32)
        rows.append({"id": row["id"], "videoId": row["videoId"], "split": row["split"], "label": int(row["label"]), "features": features})
    return rows


def cross_validation(training_rows, l2):
    held_out_rows = []
    held_out_probabilities = []
    for video_id in sorted({row["videoId"] for row in training_rows}):
        fit_rows = [row for row in training_rows if row["videoId"] != video_id]
        validation_rows = [row for row in training_rows if row["videoId"] == video_id]
        model = fit_logistic(fit_rows, l2)
        held_out_rows.extend(validation_rows)
        held_out_probabilities.extend(predict(model, validation_rows))
    return held_out_rows, np.asarray(held_out_probabilities)


def select_hyperparameters(training_rows):
    candidates = []
    for l2 in [0.3, 1.0, 3.0, 10.0]:
        held_out_rows, probabilities = cross_validation(training_rows, l2)
        for threshold in [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]:
            result = metrics(held_out_rows, probabilities, threshold)
            candidates.append({"l2": l2, "threshold": threshold, "metrics": result})
    recall_safe = [item for item in candidates if item["metrics"]["recall"] >= 0.95]
    pool = recall_safe or candidates
    return max(pool, key=lambda item: (item["metrics"]["precision"], item["metrics"]["recall"], item["threshold"], -item["l2"]))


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
    graph = helper.make_graph(nodes, "BasketCutCandidateFusion", [input_info], [output_info], initializers)
    model_proto = helper.make_model(graph, producer_name="BasketCut", opset_imports=[helper.make_opsetid("", 17)])
    model_proto.ir_version = 10
    onnx.checker.check_model(model_proto)
    onnx.save(model_proto, MODEL_PATH)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--training-only", action="store_true", help="只读取训练候选并报告留一来源交叉验证")
    args = parser.parse_args()
    if not FUSION_MANIFEST.exists():
        raise FileNotFoundError("缺少候选融合数据集，请先运行 npm run dataset:candidate-fusion")
    manifest = json.loads(FUSION_MANIFEST.read_text("utf8"))
    rows = load_rows(manifest, {"train"} if args.training_only else None)
    training_rows = [row for row in rows if row["split"] == "train"]
    selected = select_hyperparameters(training_rows)
    visual_only_rows = [{**row, "features": row["features"][:163]} for row in training_rows]
    visual_only_selected = select_hyperparameters(visual_only_rows)
    training_report = {
        "featureVersion": manifest["featurePolicy"],
        "featureCount": len(training_rows[0]["features"]),
        "trainVideos": sorted({row["videoId"] for row in training_rows}),
        "trainSamples": len(training_rows),
        "selectedL2": selected["l2"],
        "selectedThreshold": selected["threshold"],
        "trainingVideoCrossValidation": rounded_metrics(selected["metrics"]),
        "visualOnlyTrainingVideoCrossValidation": rounded_metrics(visual_only_selected["metrics"]),
        "visualOnlySelectedL2": visual_only_selected["l2"],
        "visualOnlySelectedThreshold": visual_only_selected["threshold"],
        "validationOrTestRead": False,
    }
    if args.training_only:
        print(json.dumps(training_report, ensure_ascii=False, indent=2))
        return
    validation_rows = [row for row in rows if row["split"] == "validation"]
    model = fit_logistic(training_rows, selected["l2"])
    training_probabilities = predict(model, training_rows)
    validation_probabilities = predict(model, validation_rows)
    visual_only_model = fit_logistic(visual_only_rows, visual_only_selected["l2"])
    visual_only_validation_rows = [{**row, "features": row["features"][:163]} for row in validation_rows]
    visual_only_validation_probabilities = predict(visual_only_model, visual_only_validation_rows)
    feature_count = len(training_rows[0]["features"])
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    export_onnx(model, feature_count)
    ids = "\n".join(sorted(row["id"] for row in rows)).encode("utf8")
    parity_row = validation_rows[0]
    parity_score = float(predict(model, [parity_row])[0])
    metadata = {
        "schemaVersion": 1,
        "modelType": "candidate-visual-event-fusion-logistic",
        "modelVersion": "0.1.0-experiment",
        "activation": "shadow",
        "featureVersion": manifest["featurePolicy"],
        "featureCount": feature_count,
        "visualFeatureCount": feature_count - len(EVENT_FEATURE_NAMES),
        "eventFeatureNames": EVENT_FEATURE_NAMES,
        "threshold": selected["threshold"],
        "hyperparameters": {"l2": selected["l2"], "selection": "training-source-leave-one-out-recall-guardrail"},
        "dataset": {"manifestGeneratedAt": manifest["generatedAt"], "sampleIdSha256": hashlib.sha256(ids).hexdigest(), "trainSamples": len(training_rows), "validationSamples": len(validation_rows)},
        "metrics": {
            "trainingVideoCrossValidation": rounded_metrics(selected["metrics"]),
            "training": rounded_metrics(metrics(training_rows, training_probabilities, selected["threshold"])),
            "validationCandidateClassification": rounded_metrics(metrics(validation_rows, validation_probabilities, selected["threshold"])),
            "visualOnlyValidationCandidateClassification": rounded_metrics(metrics(visual_only_validation_rows, visual_only_validation_probabilities, visual_only_selected["threshold"])),
        },
        "parityFixture": {"sampleId": parity_row["id"], "features": [round(float(value), 8) for value in parity_row["features"]], "score": round(parity_score, 8)},
        "limitations": ["只评估检测器已产生的候选，不能代表整段视频漏检召回率", "62分钟事件几何由保存轨迹重建", "4至6号缺少候选级负样本，未用于融合模型精确率评估", "实验模型不自动进入客户端"],
    }
    METADATA_PATH.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", "utf8")
    print(json.dumps(metadata["metrics"], ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
