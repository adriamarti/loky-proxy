from __future__ import annotations

import io
import os
import re
import threading
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageOps
import zxingcpp

SIGNATURE_CUE_REGEX = re.compile(
    r"\b("
    r"firmado|fdo\.?|firma\s+del|firma\s+autorizada|conforme|r[úu]brica|"
    r"arrendatario|arrendador|trabajador|cliente|representante|por\s+la\s+parte"
    r")\b",
    re.IGNORECASE,
)


def decode_and_normalize_image(
    image_bytes: bytes, max_dimension: int = 4096
) -> tuple[Image.Image, np.ndarray]:
    """Decode image bytes in RAM, apply EXIF orientation, and cap dimensions."""
    with Image.open(io.BytesIO(image_bytes)) as raw:
        img = ImageOps.exif_transpose(raw)
        if img.mode != "RGB":
            img = img.convert("RGB")
        else:
            img = img.copy()

    w, h = img.size
    if max_dimension > 0 and max(w, h) > max_dimension:
        scale = max_dimension / float(max(w, h))
        new_size = (max(1, int(round(w * scale))), max(1, int(round(h * scale))))
        img = img.resize(new_size, Image.Resampling.LANCZOS)

    rgb = np.asarray(img)
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    return img, bgr


def _char_width_weight(ch: str) -> float:
    if ch in "ilI|!.,:;'`1íìîï":
        return 0.40
    if ch in " tfrj()[]-/":
        return 0.55
    if ch in "WMmw@%&":
        return 1.35
    if ch.isupper() or ch.isdigit():
        return 1.12
    return 0.95


def split_ocr_line_to_words(
    box_4pts: list[list[float]], text: str, score: float, line_index: int
) -> list[dict[str, Any]]:
    """Split a RapidOCR line polygon into word entries with proportional x-bounds."""
    clean_text = text.strip()
    if not clean_text or not box_4pts:
        return []

    xs = [float(pt[0]) for pt in box_4pts]
    ys = [float(pt[1]) for pt in box_4pts]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    line_w = max(1.0, x1 - x0)

    cum = [0.0]
    for ch in clean_text:
        cum.append(cum[-1] + _char_width_weight(ch))
    total_w = max(1e-6, cum[-1])

    words: list[dict[str, Any]] = []
    for match in re.finditer(r"\S+", clean_text):
        word_text = match.group(0)
        start_ratio = cum[match.start()] / total_w
        end_ratio = cum[match.end()] / total_w
        wx0 = x0 + start_ratio * line_w
        wx1 = x0 + end_ratio * line_w
        words.append(
            {
                "text": word_text,
                "bbox": {
                    "x0": round(wx0, 2),
                    "y0": round(y0, 2),
                    "x1": round(wx1, 2),
                    "y1": round(y1, 2),
                },
                "lineIndex": line_index,
                "confidence": round(float(score), 4),
            }
        )

    return words


def _sort_ocr_items(items: list[tuple[Any, str, float]]) -> list[tuple[Any, str, float]]:
    """Sort OCR line detections in natural top-to-bottom, left-to-right reading order."""
    parsed: list[tuple[float, float, Any, str, float]] = []
    heights: list[float] = []

    for box, text, score in items:
        xs = [float(pt[0]) for pt in box]
        ys = [float(pt[1]) for pt in box]
        x0, y0 = min(xs), min(ys)
        h = max(1.0, max(ys) - y0)
        heights.append(h)
        parsed.append((y0, x0, box, text, score))

    median_h = float(np.median(heights)) if heights else 20.0
    row_bucket = max(8.0, median_h * 0.6)
    parsed.sort(key=lambda item: (int(round(item[0] / row_bucket)), item[1]))
    return [(box, text, score) for _, _, box, text, score in parsed]


class OcrRunner:
    """Lazy thread-safe wrapper around RapidOCR (PP-OCRv4 ONNX)."""

    def __init__(self) -> None:
        self._engine: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._engine is not None

    def warmup(self) -> None:
        self._ensure_loaded()

    def _ensure_loaded(self) -> Any:
        if self._engine is not None:
            return self._engine
        with self._lock:
            if self._engine is None:
                from rapidocr_onnxruntime import RapidOCR

                self._engine = RapidOCR()
        return self._engine

    def recognize(self, bgr_img: np.ndarray) -> dict[str, Any]:
        engine = self._ensure_loaded()
        raw_result, _ = engine(bgr_img)
        if not raw_result:
            return {"text": "", "words": []}

        sorted_items = _sort_ocr_items(
            [
                (entry[0], str(entry[1]), float(entry[2]))
                for entry in raw_result
                if entry and len(entry) >= 3 and str(entry[1]).strip()
            ]
        )

        lines: list[str] = []
        words: list[dict[str, Any]] = []
        for line_idx, (box, text, score) in enumerate(sorted_items):
            clean = text.strip()
            if not clean:
                continue
            lines.append(clean)
            words.extend(split_ocr_line_to_words(box, clean, score, line_idx))

        return {"text": "\n".join(lines), "words": words}


class FaceDetector:
    """ONNX YuNet face detector with automatic OpenCV Haar cascade fallback."""

    def __init__(self, cache_dir: str | None = None) -> None:
        self._cache_dir = Path(
            cache_dir or os.environ.get("DOCPROC_CACHE_DIR", "/app/.cache/docproc")
        )
        self._yunet_path = self._cache_dir / "face_detection_yunet_2023mar.onnx"
        self._detector: Any = None
        self._backend = "none"
        self._lock = threading.Lock()
        self._init_detector()

    @property
    def backend(self) -> str:
        return self._backend

    def _init_detector(self) -> None:
        if self._yunet_path.is_file() and hasattr(cv2, "FaceDetectorYN"):
            try:
                self._detector = cv2.FaceDetectorYN.create(
                    model=str(self._yunet_path),
                    config="",
                    input_size=(320, 320),
                    score_threshold=0.75,
                    nms_threshold=0.3,
                    top_k=5000,
                )
                self._backend = "yunet"
                return
            except Exception:
                self._detector = None

        haar_path = Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"
        if haar_path.is_file():
            cascade = cv2.CascadeClassifier(str(haar_path))
            if not cascade.empty():
                self._detector = cascade
                self._backend = "haar"

    def detect(self, bgr_img: np.ndarray) -> list[dict[str, Any]]:
        if self._detector is None:
            return []

        h, w = bgr_img.shape[:2]
        if h < 20 or w < 20:
            return []

        results: list[dict[str, Any]] = []
        with self._lock:
            if self._backend == "yunet":
                self._detector.setInputSize((w, h))
                _, faces = self._detector.detect(bgr_img)
                if faces is None:
                    return []
                for face in faces:
                    x, y, bw, bh = [float(v) for v in face[:4]]
                    score = float(face[14]) if len(face) > 14 else 0.85
                    if bw <= 0 or bh <= 0:
                        continue
                    results.append(
                        {
                            "type": "FACE",
                            "bbox": {
                                "x0": max(0.0, round(x, 2)),
                                "y0": max(0.0, round(y, 2)),
                                "x1": min(float(w), round(x + bw, 2)),
                                "y1": min(float(h), round(y + bh, 2)),
                            },
                            "confidence": round(score, 4),
                        }
                    )
            elif self._backend == "haar":
                gray = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2GRAY)
                faces = self._detector.detectMultiScale(
                    gray,
                    scaleFactor=1.1,
                    minNeighbors=5,
                    minSize=(32, 32),
                )
                for x, y, bw, bh in faces:
                    results.append(
                        {
                            "type": "FACE",
                            "bbox": {
                                "x0": max(0.0, float(x)),
                                "y0": max(0.0, float(y)),
                                "x1": min(float(w), float(x + bw)),
                                "y1": min(float(h), float(y + bh)),
                            },
                            "confidence": 0.8,
                        }
                    )

        return results


def detect_qr_codes(bgr_img: np.ndarray) -> list[dict[str, Any]]:
    """Detect QR codes and barcodes deterministically via zxing-cpp."""
    rgb = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2RGB)
    h, w = bgr_img.shape[:2]
    results: list[dict[str, Any]] = []

    barcodes = zxingcpp.read_barcodes(rgb)
    for barcode in barcodes:
        pos = barcode.position
        pts = [
            (pos.top_left.x, pos.top_left.y),
            (pos.top_right.x, pos.top_right.y),
            (pos.bottom_right.x, pos.bottom_right.y),
            (pos.bottom_left.x, pos.bottom_left.y),
        ]
        xs = [float(p[0]) for p in pts]
        ys = [float(p[1]) for p in pts]
        x0 = max(0.0, min(xs))
        y0 = max(0.0, min(ys))
        x1 = min(float(w), max(xs))
        y1 = min(float(h), max(ys))
        if x1 <= x0 or y1 <= y0:
            continue
        results.append(
            {
                "type": "QR",
                "bbox": {
                    "x0": round(x0, 2),
                    "y0": round(y0, 2),
                    "x1": round(x1, 2),
                    "y1": round(y1, 2),
                },
                "confidence": 1.0,
            }
        )

    return results


def _iou(a: dict[str, float], b: dict[str, float]) -> float:
    ix0 = max(a["x0"], b["x0"])
    iy0 = max(a["y0"], b["y0"])
    ix1 = min(a["x1"], b["x1"])
    iy1 = min(a["y1"], b["y1"])
    inter = max(0.0, ix1 - ix0) * max(0.0, iy1 - iy0)
    if inter <= 0:
        return 0.0
    area_a = max(0.0, a["x1"] - a["x0"]) * max(0.0, a["y1"] - a["y0"])
    area_b = max(0.0, b["x1"] - b["x0"]) * max(0.0, b["y1"] - b["y0"])
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def _merge_overlapping_boxes(items: list[dict[str, Any]], iou_threshold: float = 0.25) -> list[dict[str, Any]]:
    if len(items) <= 1:
        return items

    sorted_items = sorted(items, key=lambda it: float(it.get("confidence", 0.0)), reverse=True)
    merged: list[dict[str, Any]] = []

    for candidate in sorted_items:
        cb = candidate["bbox"]
        matched = False
        for existing in merged:
            eb = existing["bbox"]
            if _iou(cb, eb) >= iou_threshold:
                eb["x0"] = min(eb["x0"], cb["x0"])
                eb["y0"] = min(eb["y0"], cb["y0"])
                eb["x1"] = max(eb["x1"], cb["x1"])
                eb["y1"] = max(eb["y1"], cb["y1"])
                existing["confidence"] = max(existing["confidence"], candidate["confidence"])
                matched = True
                break
        if not matched:
            merged.append(
                {
                    "type": candidate["type"],
                    "bbox": dict(cb),
                    "confidence": candidate["confidence"],
                }
            )

    return merged


def _group_words_by_line(ocr_words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_line: dict[int, list[dict[str, Any]]] = {}
    for w in ocr_words:
        idx = int(w.get("lineIndex", 0))
        by_line.setdefault(idx, []).append(w)

    lines: list[dict[str, Any]] = []
    for idx in sorted(by_line.keys()):
        group = by_line[idx]
        text = " ".join(str(w.get("text", "")).strip() for w in group).strip()
        if not text:
            continue
        x0 = min(float(w["bbox"]["x0"]) for w in group)
        y0 = min(float(w["bbox"]["y0"]) for w in group)
        x1 = max(float(w["bbox"]["x1"]) for w in group)
        y1 = max(float(w["bbox"]["y1"]) for w in group)
        lines.append({"text": text, "bbox": {"x0": x0, "y0": y0, "x1": x1, "y1": y1}})
    return lines


def detect_signatures(
    bgr_img: np.ndarray,
    ocr_words: list[dict[str, Any]],
    excluded_boxes: list[dict[str, float]] | None = None,
) -> list[dict[str, Any]]:
    """Detect handwritten signatures using Spanish label ROI cues + non-text ink clusters."""
    h, w = bgr_img.shape[:2]
    if h < 40 or w < 40:
        return []

    gray = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2GRAY)
    binary = cv2.adaptiveThreshold(
        gray,
        255,
        cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY_INV,
        25,
        15,
    )

    # Remove straight horizontal and vertical table/ruling lines
    horiz_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (max(25, w // 25), 1))
    vert_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (1, max(25, h // 25)))
    horiz_lines = cv2.morphologyEx(binary, cv2.MORPH_OPEN, horiz_kernel)
    vert_lines = cv2.morphologyEx(binary, cv2.MORPH_OPEN, vert_kernel)
    ink_mask = cv2.subtract(binary, cv2.bitwise_or(horiz_lines, vert_lines))

    # Zero out printed OCR words and excluded visual detections (faces/QRs)
    margin = 3
    for word in ocr_words:
        bb = word.get("bbox")
        if not bb:
            continue
        wx0 = max(0, int(bb["x0"]) - margin)
        wy0 = max(0, int(bb["y0"]) - margin)
        wx1 = min(w, int(bb["x1"]) + margin)
        wy1 = min(h, int(bb["y1"]) + margin)
        ink_mask[wy0:wy1, wx0:wx1] = 0

    for bb in excluded_boxes or []:
        ex0 = max(0, int(bb["x0"]) - margin)
        ey0 = max(0, int(bb["y0"]) - margin)
        ex1 = min(w, int(bb["x1"]) + margin)
        ey1 = min(h, int(bb["y1"]) + margin)
        ink_mask[ey0:ey1, ex0:ex1] = 0

    candidates: list[dict[str, Any]] = []

    # Pass 1: Spanish signature-label ROI cues
    for line in _group_words_by_line(ocr_words):
        if not SIGNATURE_CUE_REGEX.search(line["text"]):
            continue
        lb = line["bbox"]
        line_h = max(14.0, lb["y1"] - lb["y0"])

        # Search immediately below and slightly to the right of the signature label
        roi_x0 = max(0, int(lb["x0"] - line_h * 1.5))
        roi_x1 = min(w, int(max(lb["x1"] + line_h * 10.0, lb["x0"] + w * 0.35)))
        roi_y0 = max(0, int(lb["y0"] - line_h * 1.0))
        roi_y1 = min(h, int(lb["y1"] + line_h * 6.0))
        if roi_x1 <= roi_x0 or roi_y1 <= roi_y0:
            continue

        roi = ink_mask[roi_y0:roi_y1, roi_x0:roi_x1]
        nonzero = int(cv2.countNonZero(roi))
        roi_area = float(roi.shape[0] * roi.shape[1])
        if nonzero >= 120 and (nonzero / max(1.0, roi_area)) >= 0.004:
            pts = cv2.findNonZero(roi)
            if pts is not None:
                rx, ry, rw, rh = cv2.boundingRect(pts)
                if rw >= 30 and rh >= 12:
                    candidates.append(
                        {
                            "type": "SIGNATURE",
                            "bbox": {
                                "x0": float(roi_x0 + rx),
                                "y0": float(roi_y0 + ry),
                                "x1": float(roi_x0 + rx + rw),
                                "y1": float(roi_y0 + ry + rh),
                            },
                            "confidence": 0.9,
                        }
                    )

    # Pass 2: Standalone cursive handwritten ink clusters
    dilate_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 7))
    grouped = cv2.dilate(ink_mask, dilate_kernel, iterations=1)
    contours, _ = cv2.findContours(grouped, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    for cnt in contours:
        x, y, cw, ch = cv2.boundingRect(cnt)
        if cw < 50 or cw > w * 0.55:
            continue
        if ch < 18 or ch > h * 0.25:
            continue
        aspect = cw / float(max(1, ch))
        if aspect < 1.2 or aspect > 9.0:
            continue

        hull = cv2.convexHull(cnt)
        hull_area = float(cv2.contourArea(hull))
        cnt_area = float(cv2.contourArea(cnt))
        solidity = cnt_area / hull_area if hull_area > 0 else 1.0
        if solidity >= 0.55:
            continue

        roi_ink = ink_mask[y : y + ch, x : x + cw]
        density = float(cv2.countNonZero(roi_ink)) / float(max(1, cw * ch))
        if density < 0.03 or density > 0.45:
            continue

        candidates.append(
            {
                "type": "SIGNATURE",
                "bbox": {
                    "x0": float(x),
                    "y0": float(y),
                    "x1": float(x + cw),
                    "y1": float(y + ch),
                },
                "confidence": 0.75,
            }
        )

    return _merge_overlapping_boxes(candidates, iou_threshold=0.25)
