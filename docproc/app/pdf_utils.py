from __future__ import annotations

import base64
import io
from typing import Any

import cv2
import numpy as np
import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

from .detectors import OcrRunner


class DocprocHttpError(Exception):
    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _normalize_line(line: str) -> str:
    return " ".join(line.strip().lower().split())


def _merge_digital_and_ocr(digital_text: str, ocr_text: str) -> str:
    if not ocr_text or not ocr_text.strip():
        return digital_text

    normalized_digital = _normalize_line(digital_text)
    extras: list[str] = []
    for raw_line in ocr_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        norm = _normalize_line(line)
        if len(norm) < 2:
            continue
        if norm not in normalized_digital:
            extras.append(line)

    if not extras:
        return digital_text
    return f"{digital_text}\n" + "\n".join(extras)


def _open_pdf(pdf_bytes: bytes, max_pages: int) -> pdfium.PdfDocument:
    try:
        pdf = pdfium.PdfDocument(pdf_bytes)
    except Exception as exc:
        msg = str(exc)
        if "password" in msg.lower() or "encrypt" in msg.lower():
            raise DocprocHttpError(
                422,
                "encrypted_pdf_unsupported",
                "Encrypted or password-protected PDFs cannot be inspected for personal data",
            ) from exc
        raise DocprocHttpError(422, "malformed_attachment", f"Failed to parse PDF: {msg}") from exc

    if len(pdf) > max_pages:
        total = len(pdf)
        pdf.close()
        raise DocprocHttpError(
            413,
            "attachment_page_limit_exceeded",
            f"PDF has {total} pages, exceeding the maximum allowed limit of {max_pages}",
        )

    return pdf


def extract_pdf_pages(
    pdf_bytes: bytes,
    ocr_runner: OcrRunner,
    max_pages: int = 30,
    min_digital_chars: int = 30,
    scale: float = 2.0,
) -> dict[str, Any]:
    pdf = _open_pdf(pdf_bytes, max_pages)
    pages: list[dict[str, Any]] = []

    try:
        num_pages = len(pdf)
        for index in range(num_pages):
            page = pdf[index]
            text_page = None
            try:
                text_page = page.get_textpage()
                digital_text = (text_page.get_text_range() or "").strip()
                has_images = any(
                    True for _ in page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE])
                )
                is_scanned = len(digital_text) < min_digital_chars

                if is_scanned or has_images:
                    pil_img = page.render(scale=scale).to_pil().convert("RGB")
                    bgr = cv2.cvtColor(np.asarray(pil_img), cv2.COLOR_RGB2BGR)
                    ocr_result = ocr_runner.recognize(bgr)
                    ocr_text = ocr_result.get("text", "")
                    if is_scanned:
                        pages.append(
                            {
                                "pageNumber": index + 1,
                                "text": ocr_text.strip(),
                                "usedOcr": True,
                            }
                        )
                    else:
                        merged = _merge_digital_and_ocr(digital_text, ocr_text)
                        pages.append(
                            {
                                "pageNumber": index + 1,
                                "text": merged,
                                "usedOcr": True,
                            }
                        )
                else:
                    pages.append(
                        {
                            "pageNumber": index + 1,
                            "text": digital_text,
                            "usedOcr": False,
                        }
                    )
            finally:
                if text_page is not None:
                    text_page.close()
                page.close()

        return {"numPages": num_pages, "pages": pages}
    finally:
        pdf.close()


def render_pdf_pages(
    pdf_bytes: bytes, max_pages: int = 30, scale: float = 2.0
) -> dict[str, Any]:
    pdf = _open_pdf(pdf_bytes, max_pages)
    pages_base64: list[str] = []

    try:
        num_pages = len(pdf)
        for index in range(num_pages):
            page = pdf[index]
            try:
                pil_img = page.render(scale=scale).to_pil().convert("RGB")
                buf = io.BytesIO()
                pil_img.save(buf, format="PNG")
                pages_base64.append(base64.b64encode(buf.getvalue()).decode("ascii"))
            finally:
                page.close()

        return {"numPages": num_pages, "pagesBase64": pages_base64}
    finally:
        pdf.close()
