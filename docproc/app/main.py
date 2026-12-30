from __future__ import annotations

import asyncio
import base64
import hmac
import logging
import os
from contextlib import asynccontextmanager
from typing import Any

from fastapi import Depends, FastAPI, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .detectors import (
    FaceDetector,
    OcrRunner,
    decode_and_normalize_image,
    detect_qr_codes,
    detect_signatures,
)
from .pdf_utils import DocprocHttpError, extract_pdf_pages, render_pdf_pages

logger = logging.getLogger("docproc")

MAX_CONCURRENCY = max(1, int(os.environ.get("MAX_CONCURRENCY", "2")))
DOCPROC_AUTH_TOKEN = os.environ.get("DOCPROC_AUTH_TOKEN", "").strip()
DOCPROC_CACHE_DIR = os.environ.get("DOCPROC_CACHE_DIR", "/app/.cache/docproc")
DOCPROC_WARMUP = os.environ.get("DOCPROC_WARMUP", "true").strip().lower() in {
    "1",
    "true",
    "yes",
}

ocr_runner = OcrRunner()
face_detector = FaceDetector(cache_dir=DOCPROC_CACHE_DIR)
semaphore = asyncio.Semaphore(MAX_CONCURRENCY)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if DOCPROC_WARMUP:
        try:
            await asyncio.to_thread(ocr_runner.warmup)
        except Exception as exc:
            logger.warning("OCR warmup failed: %s", exc)
    yield


app = FastAPI(title="LokyProxy docproc sidecar", version="0.1.0", lifespan=lifespan)


@app.exception_handler(DocprocHttpError)
async def handle_docproc_error(_request: Request, exc: DocprocHttpError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": {"code": exc.code, "message": exc.message}},
    )


def verify_auth(authorization: str | None = Header(default=None)) -> None:
    if not DOCPROC_AUTH_TOKEN:
        return
    if not authorization or not authorization.lower().startswith("bearer "):
        raise DocprocHttpError(401, "authentication_error", "Missing or invalid authorization token")
    provided = authorization.split(" ", 1)[1].strip()
    if not hmac.compare_digest(provided.encode("utf-8"), DOCPROC_AUTH_TOKEN.encode("utf-8")):
        raise DocprocHttpError(401, "authentication_error", "Missing or invalid authorization token")


def _decode_base64_payload(raw_b64: str) -> bytes:
    try:
        return base64.b64decode(raw_b64, validate=True)
    except Exception as exc:
        raise DocprocHttpError(400, "malformed_attachment", "Invalid base64 payload") from exc


class AnalyzeImageRequest(BaseModel):
    image_base64: str = Field(..., min_length=1)
    max_dimension: int = Field(default=4096, ge=64, le=8192)
    detect_faces: bool = True
    detect_qr: bool = True
    detect_signatures: bool = True


class ExtractPdfRequest(BaseModel):
    pdf_base64: str = Field(..., min_length=1)
    max_pages: int = Field(default=30, ge=1, le=200)
    min_digital_chars: int = Field(default=30, ge=1, le=500)
    scale: float = Field(default=2.0, gt=0.25, le=4.0)


class RenderPdfRequest(BaseModel):
    pdf_base64: str = Field(..., min_length=1)
    max_pages: int = Field(default=30, ge=1, le=200)
    scale: float = Field(default=2.0, gt=0.25, le=4.0)


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "ocrReady": ocr_runner.ready,
        "faceDetector": face_detector.backend,
        "qrEnabled": True,
        "signatureDetection": True,
        "maxConcurrency": MAX_CONCURRENCY,
    }


def _analyze_image_sync(payload: AnalyzeImageRequest) -> dict[str, Any]:
    image_bytes = _decode_base64_payload(payload.image_base64)
    try:
        pil_img, bgr_img = decode_and_normalize_image(image_bytes, payload.max_dimension)
    except Exception as exc:
        raise DocprocHttpError(422, "malformed_attachment", f"Failed to decode image: {exc}") from exc

    width, height = pil_img.size
    ocr_result = ocr_runner.recognize(bgr_img)
    words = ocr_result.get("words", [])
    visual_pii: list[dict[str, Any]] = []
    excluded_boxes: list[dict[str, float]] = []

    if payload.detect_faces:
        faces = face_detector.detect(bgr_img)
        visual_pii.extend(faces)
        excluded_boxes.extend(item["bbox"] for item in faces)

    if payload.detect_qr:
        qrs = detect_qr_codes(bgr_img)
        visual_pii.extend(qrs)
        excluded_boxes.extend(item["bbox"] for item in qrs)

    if payload.detect_signatures:
        signatures = detect_signatures(bgr_img, words, excluded_boxes=excluded_boxes)
        visual_pii.extend(signatures)

    return {
        "width": width,
        "height": height,
        "text": ocr_result.get("text", ""),
        "words": words,
        "visualPii": visual_pii,
    }


@app.post("/v1/analyze-image", dependencies=[Depends(verify_auth)])
async def analyze_image(payload: AnalyzeImageRequest) -> dict[str, Any]:
    async with semaphore:
        return await asyncio.to_thread(_analyze_image_sync, payload)


@app.post("/v1/extract-pdf", dependencies=[Depends(verify_auth)])
async def extract_pdf(payload: ExtractPdfRequest) -> dict[str, Any]:
    pdf_bytes = _decode_base64_payload(payload.pdf_base64)
    async with semaphore:
        return await asyncio.to_thread(
            extract_pdf_pages,
            pdf_bytes,
            ocr_runner,
            payload.max_pages,
            payload.min_digital_chars,
            payload.scale,
        )


@app.post("/v1/render-pdf", dependencies=[Depends(verify_auth)])
async def render_pdf(payload: RenderPdfRequest) -> dict[str, Any]:
    pdf_bytes = _decode_base64_payload(payload.pdf_base64)
    async with semaphore:
        return await asyncio.to_thread(
            render_pdf_pages,
            pdf_bytes,
            payload.max_pages,
            payload.scale,
        )
