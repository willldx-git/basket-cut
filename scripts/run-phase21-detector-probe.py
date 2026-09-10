#!/usr/bin/env python3
"""Run a pinned, local-only Phase 21 basketball detector probe.

The caller supplies both the model hash and every inference parameter. This
script never downloads, trains, enables, or copies a model into the product.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


REPORT_SCHEMA = "basketcut.phase21.detector-probe.v1"
EXPECTED_NAMES = {0: "Basketball", 1: "Basketball Hoop"}
HEX_64 = re.compile(r"^[0-9a-fA-F]{64}$")
HEX_40 = re.compile(r"^[0-9a-fA-F]{40}$")
SAFE_ID = re.compile(r"^[A-Za-z0-9._-]+$")


class ContractError(ValueError):
    pass


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def finite_number(value: Any, label: str, minimum: float | None = None) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ContractError(f"{label} 必须是有限数值")
    number = float(value)
    if minimum is not None and number < minimum:
        raise ContractError(f"{label} 必须大于等于 {minimum}")
    return number


def positive_integer(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ContractError(f"{label} 必须是正整数")
    return value


def load_manifest(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise ContractError(f"输入清单不存在：{path}")
    try:
        manifest = json.loads(path.read_text("utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ContractError(f"输入清单无法解析：{error}") from error
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1:
        raise ContractError("输入清单 schemaVersion 必须为 1")
    dataset_id = manifest.get("datasetId")
    if not isinstance(dataset_id, str) or not SAFE_ID.fullmatch(dataset_id):
        raise ContractError("输入清单 datasetId 仅允许字母、数字、点、下划线和连字符")
    video_identity = manifest.get("videoIdentity")
    if not isinstance(video_identity, str) or not HEX_64.fullmatch(video_identity):
        raise ContractError("输入清单 videoIdentity 必须是 64 位十六进制 SHA256")
    frames = manifest.get("frames")
    if not isinstance(frames, list) or not frames:
        raise ContractError("输入清单 frames 必须是非空数组")
    seen_ids: set[str] = set()
    normalized_frames: list[dict[str, Any]] = []
    for index, frame in enumerate(frames):
        label = f"frames[{index}]"
        if not isinstance(frame, dict):
            raise ContractError(f"{label} 必须是对象")
        frame_id = frame.get("id")
        if not isinstance(frame_id, str) or not SAFE_ID.fullmatch(frame_id):
            raise ContractError(f"{label}.id 仅允许字母、数字、点、下划线和连字符")
        if frame_id in seen_ids:
            raise ContractError(f"帧 id 重复：{frame_id}")
        seen_ids.add(frame_id)
        raw_path = frame.get("path")
        if not isinstance(raw_path, str) or not raw_path:
            raise ContractError(f"{label}.path 必须是非空字符串")
        frame_path = Path(raw_path).expanduser().resolve()
        if not frame_path.is_file():
            raise ContractError(f"帧文件不存在：{frame_id}")
        time_seconds = finite_number(frame.get("timeSeconds"), f"{label}.timeSeconds", 0)
        crop = frame.get("crop")
        normalized_crop = None
        if crop is not None:
            if not isinstance(crop, dict):
                raise ContractError(f"{label}.crop 必须是对象")
            x = finite_number(crop.get("x"), f"{label}.crop.x", 0)
            y = finite_number(crop.get("y"), f"{label}.crop.y", 0)
            width = finite_number(crop.get("width"), f"{label}.crop.width")
            height = finite_number(crop.get("height"), f"{label}.crop.height")
            if width <= 0 or height <= 0:
                raise ContractError(f"{label}.crop 宽高必须大于 0")
            if any(not number.is_integer() for number in (x, y, width, height)):
                raise ContractError(f"{label}.crop 坐标与宽高必须是整数")
            normalized_crop = {"x": int(x), "y": int(y), "width": int(width), "height": int(height)}
        normalized_frames.append({
            "id": frame_id,
            "path": frame_path,
            "timeSeconds": time_seconds,
            "crop": normalized_crop,
        })
    return {
        "schemaVersion": 1,
        "datasetId": dataset_id,
        "videoIdentity": video_identity.lower(),
        "frames": normalized_frames,
    }


def validate_args(args: argparse.Namespace) -> tuple[Path, Path, dict[str, Any], str]:
    if not HEX_64.fullmatch(args.expected_sha256):
        raise ContractError("--expected-sha256 必须是 64 位十六进制")
    if not HEX_40.fullmatch(args.model_origin_commit):
        raise ContractError("--model-origin-commit 必须是 40 位十六进制提交")
    model_path = Path(args.model).expanduser().resolve()
    manifest_path = Path(args.manifest).expanduser().resolve()
    if not model_path.is_file():
        raise ContractError(f"模型文件不存在：{model_path}")
    actual_sha256 = file_sha256(model_path)
    if actual_sha256.lower() != args.expected_sha256.lower():
        raise ContractError(f"模型 SHA256 不匹配：expected={args.expected_sha256.lower()} actual={actual_sha256}")
    if model_path == manifest_path:
        raise ContractError("模型文件与输入清单不能是同一文件")
    manifest = load_manifest(manifest_path)
    if args.input_size <= 0 or args.input_size % 32 != 0:
        raise ContractError("--input-size 必须是能被 32 整除的正整数")
    if args.batch <= 0:
        raise ContractError("--batch 必须是正整数")
    if not 0 < args.confidence <= 1:
        raise ContractError("--confidence 必须在 (0, 1] 内")
    if not 0 < args.iou <= 1:
        raise ContractError("--iou 必须在 (0, 1] 内")
    return model_path, manifest_path, manifest, actual_sha256


def output_target(raw_output: str | None, model_path: Path, manifest_path: Path) -> Path:
    if not raw_output:
        raise ContractError("非 validate-only 模式必须提供 --output")
    output_path = Path(raw_output).expanduser().resolve()
    if output_path in (model_path, manifest_path):
        raise ContractError("输出不得覆盖模型或输入清单")
    if output_path.exists() or output_path.is_symlink():
        raise ContractError(f"输出已存在，拒绝覆盖：{output_path}")
    if not output_path.parent.is_dir():
        raise ContractError(f"输出目录不存在：{output_path.parent}")
    return output_path


def normalize_names(names: Any) -> dict[int, str]:
    if isinstance(names, list):
        return {index: str(name) for index, name in enumerate(names)}
    if isinstance(names, dict):
        try:
            return {int(key): str(value) for key, value in names.items()}
        except (TypeError, ValueError) as error:
            raise ContractError(f"模型类别映射非法：{names}") from error
    raise ContractError("模型没有可识别的类别映射")


def write_exclusive_json(path: Path, report: dict[str, Any]) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(path, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(report, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
    except Exception:
        path.unlink(missing_ok=True)
        raise


def run_probe(args: argparse.Namespace, model_path: Path, manifest: dict[str, Any], sha256: str) -> dict[str, Any]:
    previous_config_dir = os.environ.get("YOLO_CONFIG_DIR")
    with tempfile.TemporaryDirectory(prefix="basketcut-phase21-ultralytics-") as runtime_dir:
        os.environ["YOLO_CONFIG_DIR"] = runtime_dir
        try:
            return run_probe_in_isolated_runtime(args, model_path, manifest, sha256)
        finally:
            if previous_config_dir is None:
                os.environ.pop("YOLO_CONFIG_DIR", None)
            else:
                os.environ["YOLO_CONFIG_DIR"] = previous_config_dir


def run_probe_in_isolated_runtime(
    args: argparse.Namespace,
    model_path: Path,
    manifest: dict[str, Any],
    sha256: str,
) -> dict[str, Any]:
    try:
        import cv2
        import torch
        import ultralytics
        from ultralytics import YOLO
    except ImportError as error:
        raise ContractError(f"隔离运行时缺少依赖：{error}") from error
    if ultralytics.__version__ != args.expected_ultralytics:
        raise ContractError(
            f"Ultralytics 版本不匹配：expected={args.expected_ultralytics} actual={ultralytics.__version__}"
        )
    if args.device == "mps" and not torch.backends.mps.is_available():
        raise ContractError("请求 mps，但当前运行环境不可用；请在可访问 Apple GPU 的本机进程中运行")
    model = YOLO(str(model_path), task="detect")
    names = normalize_names(model.names)
    if names != EXPECTED_NAMES:
        raise ContractError(f"模型类别不匹配：expected={EXPECTED_NAMES} actual={names}")
    strides = [int(value) for value in model.model.stride.tolist()]
    parameter_count = sum(parameter.numel() for parameter in model.model.parameters())

    sources = []
    geometry = []
    for frame in manifest["frames"]:
        image = cv2.imread(str(frame["path"]), cv2.IMREAD_COLOR)
        if image is None:
            raise ContractError(f"无法解码帧：{frame['id']}")
        height, width = image.shape[:2]
        crop = frame["crop"]
        if crop:
            x, y = crop["x"], crop["y"]
            right, bottom = x + crop["width"], y + crop["height"]
            if right > width or bottom > height:
                raise ContractError(f"帧 {frame['id']} 的 crop 超出 {width}×{height} 图像边界")
            source = image[y:bottom, x:right]
            offset_x, offset_y = x, y
        else:
            source = image
            offset_x = offset_y = 0
        sources.append(source)
        geometry.append({
            "sourceWidth": width,
            "sourceHeight": height,
            "crop": crop,
            "offsetX": offset_x,
            "offsetY": offset_y,
        })

    results = model.predict(
        source=sources,
        device=args.device,
        imgsz=args.input_size,
        conf=args.confidence,
        iou=args.iou,
        batch=args.batch,
        agnostic_nms=False,
        max_det=300,
        verbose=False,
        save=False,
    )
    frame_reports = []
    total_detections = 0
    frames_with_ball = 0
    frames_with_hoop = 0
    for frame, frame_geometry, result in zip(manifest["frames"], geometry, results, strict=True):
        detections = []
        present: set[int] = set()
        for box in result.boxes:
            class_id = int(box.cls.item())
            if class_id not in names:
                raise ContractError(f"模型返回未知类别 id：{class_id}")
            x1, y1, x2, y2 = (float(value) for value in box.xyxy[0].tolist())
            x1 += frame_geometry["offsetX"]
            x2 += frame_geometry["offsetX"]
            y1 += frame_geometry["offsetY"]
            y2 += frame_geometry["offsetY"]
            detections.append({
                "classId": class_id,
                "className": names[class_id],
                "confidence": round(float(box.conf.item()), 6),
                "boxSourcePixels": [round(x1, 3), round(y1, 3), round(x2, 3), round(y2, 3)],
            })
            present.add(class_id)
        detections.sort(key=lambda item: (item["classId"], -item["confidence"], item["boxSourcePixels"]))
        total_detections += len(detections)
        frames_with_ball += int(0 in present)
        frames_with_hoop += int(1 in present)
        frame_reports.append({
            "id": frame["id"],
            "timeSeconds": frame["timeSeconds"],
            "sourceSize": [frame_geometry["sourceWidth"], frame_geometry["sourceHeight"]],
            "crop": frame_geometry["crop"],
            "speedMs": {key: round(float(value), 6) for key, value in result.speed.items()},
            "detections": detections,
        })

    return {
        "schemaVersion": REPORT_SCHEMA,
        "kind": "offline_detector_probe",
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "datasetId": manifest["datasetId"],
        "videoIdentity": manifest["videoIdentity"],
        "model": {
            "originCommit": args.model_origin_commit.lower(),
            "sha256": sha256,
            "ultralyticsVersion": ultralytics.__version__,
            "torchVersion": torch.__version__,
            "task": model.task,
            "names": names,
            "parameterCount": parameter_count,
            "stride": strides,
        },
        "configuration": {
            "device": args.device,
            "inputSize": args.input_size,
            "confidence": args.confidence,
            "iou": args.iou,
            "batch": args.batch,
            "preprocessing": {
                "decodedArray": "BGR uint8",
                "modelColor": "RGB (Ultralytics internal conversion)",
                "resize": "Ultralytics letterbox",
            },
            "nms": {
                "classAgnostic": False,
                "maxDetections": 300,
            },
            "outputCoordinates": "original source pixels xyxy",
            "training": False,
            "modelEnabledInProduct": False,
        },
        "summary": {
            "frameCount": len(frame_reports),
            "detectionCount": total_detections,
            "framesWithBasketball": frames_with_ball,
            "framesWithBasketballHoop": frames_with_hoop,
        },
        "frames": frame_reports,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="BasketCut Phase 21 本地离线检测探针；不下载、不训练、不启用产品模型"
    )
    parser.add_argument("--model", required=True, help="Git 外本地 best.pt 路径")
    parser.add_argument("--expected-sha256", required=True, help="预期的 64 位模型 SHA256")
    parser.add_argument("--model-origin-commit", required=True, help="固定的 40 位上游提交")
    parser.add_argument("--expected-ultralytics", default="8.3.70", help="权重实际保存版本")
    parser.add_argument("--manifest", required=True, help="帧清单 JSON")
    parser.add_argument("--output", help="新建报告 JSON；拒绝覆盖已有文件")
    parser.add_argument("--device", required=True, choices=("cpu", "mps"))
    parser.add_argument("--input-size", required=True, type=int)
    parser.add_argument("--confidence", required=True, type=float, help="仅本次诊断阈值，不是产品阈值")
    parser.add_argument("--iou", required=True, type=float)
    parser.add_argument("--batch", required=True, type=int)
    parser.add_argument("--validate-only", action="store_true", help="只校验输入与模型哈希，不加载模型")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        model_path, manifest_path, manifest, sha256 = validate_args(args)
        if args.validate_only:
            print(json.dumps({
                "valid": True,
                "datasetId": manifest["datasetId"],
                "videoIdentity": manifest["videoIdentity"],
                "frameCount": len(manifest["frames"]),
                "modelSha256": sha256,
            }, ensure_ascii=False))
            return 0
        target = output_target(args.output, model_path, manifest_path)
        report = run_probe(args, model_path, manifest, sha256)
        write_exclusive_json(target, report)
        print(json.dumps({"ok": True, "output": str(target), "summary": report["summary"]}, ensure_ascii=False))
        return 0
    except ContractError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except Exception as error:
        print(json.dumps({"error": f"探针执行失败：{type(error).__name__}: {error}"}, ensure_ascii=False), file=sys.stderr)
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
