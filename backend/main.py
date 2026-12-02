"""
Safety Detection API  (FastAPI)
--------------------------------
Run (backend folder se):
    uvicorn main:app --reload --host 0.0.0.0 --port 8000

Phir browser mein kholo:
    http://localhost:8000          -> Web UI (frontend/ folder yahin se serve hota hai)
    http://localhost:8000/docs     -> API docs
"""

import os
import shutil
import subprocess
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import List

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from ultralytics import YOLO

# ===================================================================
# CONFIG
# ===================================================================
BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIR = BASE_DIR.parent / "frontend"
RESULTS_DIR = BASE_DIR / "results"
RESULTS_DIR.mkdir(exist_ok=True)

MODEL_PATH = os.environ.get("MODEL_PATH", str(BASE_DIR / "weights" / "best.onnx"))
# Optional: agar model ke andar names na hon to  CLASS_NAMES="helmet,vest,..."  set karo
CLASS_NAMES = os.environ.get("CLASS_NAMES", "")
MAX_RESULT_FILES = 200          # purani results files auto-delete hongi

model: YOLO | None = None
model_lock = threading.Lock()   # ONNX session ko ek waqt mein ek hi request use kare


@asynccontextmanager
async def lifespan(app: FastAPI):
    global model
    if not os.path.exists(MODEL_PATH):
        print(f"WARNING: model file nahi mila: {MODEL_PATH}")
    else:
        model = YOLO(MODEL_PATH, task="detect")
        if CLASS_NAMES.strip():
            names = [n.strip() for n in CLASS_NAMES.split(",") if n.strip()]
            model.names = {i: n for i, n in enumerate(names)}
        print(f"Model loaded: {MODEL_PATH}\nClasses: {model.names}")
    yield


app = FastAPI(
    title="Safety Detection API",
    description="YOLO11 based PPE / safety equipment detection",
    version="2.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # production mein apne domain tak limit karo
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ===================================================================
# HELPERS
# ===================================================================
def ensure_model_loaded():
    if model is None:
        raise HTTPException(503, f"Model load nahi hua. MODEL_PATH check karo: '{MODEL_PATH}'")


def decode_image(data: bytes) -> np.ndarray:
    arr = np.frombuffer(data, np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)  # BGR (ultralytics ko numpy mein BGR chahiye)
    if img is None:
        raise HTTPException(400, "Image decode nahi ho saki. Valid jpg/png bhejo.")
    return img


def run_inference(img_bgr: np.ndarray, conf: float, iou: float):
    t0 = time.perf_counter()
    with model_lock:
        r = model.predict(source=img_bgr, conf=conf, iou=iou, verbose=False)[0]
    ms = round((time.perf_counter() - t0) * 1000, 1)

    detections = []
    if r.boxes is not None:
        xyxy = r.boxes.xyxy.cpu().numpy()
        cls = r.boxes.cls.cpu().numpy().astype(int)
        confs = r.boxes.conf.cpu().numpy()
        for (x1, y1, x2, y2), c, p in zip(xyxy, cls, confs):
            detections.append({
                "class_id": int(c),
                "class_name": model.names[int(c)],
                "confidence": round(float(p), 4),
                "box": [round(float(x1), 1), round(float(y1), 1), round(float(x2), 1), round(float(y2), 1)],
            })
    h, w = img_bgr.shape[:2]
    return {"width": w, "height": h, "inference_ms": ms, "count": len(detections), "detections": detections}, r


def cleanup_results():
    files = sorted(RESULTS_DIR.glob("*"), key=lambda p: p.stat().st_mtime)
    for p in files[:-MAX_RESULT_FILES]:
        try:
            p.unlink()
        except OSError:
            pass


# ===================================================================
# ROUTES
# ===================================================================
@app.get("/health", tags=["General"])
def health():
    return {
        "status": "ok",
        "model_loaded": model is not None,
        "classes": model.names if model is not None else {},
    }


@app.get("/classes", tags=["General"])
def get_classes():
    ensure_model_loaded()
    return {"classes": model.names}


@app.post("/predict/frame", tags=["Inference"])
def predict_frame(
    file: UploadFile = File(...),
    conf: float = Query(0.5, ge=0.0, le=1.0),
    iou: float = Query(0.45, ge=0.0, le=1.0),
):
    """Fast path for live video / webcam: sirf JSON detections, koi file save nahi."""
    ensure_model_loaded()
    img = decode_image(file.file.read())
    payload, _ = run_inference(img, conf, iou)
    return payload


@app.post("/predict/image", tags=["Inference"])
def predict_image(
    file: UploadFile = File(...),
    conf: float = Query(0.5, ge=0.0, le=1.0),
    iou: float = Query(0.45, ge=0.0, le=1.0),
    save: bool = Query(False, description="True = annotated image server pe save karo"),
):
    ensure_model_loaded()
    if file.content_type and not file.content_type.startswith("image/"):
        raise HTTPException(400, "Sirf image file upload karo.")
    img = decode_image(file.file.read())
    payload, r = run_inference(img, conf, iou)
    payload["filename"] = file.filename

    if save:
        name = f"{uuid.uuid4().hex}.jpg"
        cv2.imwrite(str(RESULTS_DIR / name), r.plot())
        payload["annotated_image_url"] = f"/results/{name}"
        cleanup_results()
    return payload


@app.post("/predict/batch", tags=["Inference"])
def predict_batch(
    files: List[UploadFile] = File(...),
    conf: float = Query(0.5, ge=0.0, le=1.0),
    iou: float = Query(0.45, ge=0.0, le=1.0),
):
    ensure_model_loaded()
    out = []
    for f in files:
        if f.content_type and not f.content_type.startswith("image/"):
            continue
        payload, _ = run_inference(decode_image(f.file.read()), conf, iou)
        payload["filename"] = f.filename
        out.append(payload)
    return {"results": out}


def _to_browser_mp4(src: Path) -> Path:
    """OpenCV 'mp4v' browser mein play nahi hota. ffmpeg ho to H.264 mein convert kar do."""
    if not shutil.which("ffmpeg"):
        return src
    dst = src.with_name(src.stem + "_h264.mp4")
    cmd = ["ffmpeg", "-y", "-i", str(src), "-c:v", "libx264", "-preset", "veryfast",
           "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", str(dst)]
    try:
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)
        src.unlink(missing_ok=True)
        return dst
    except Exception:
        return src


@app.post("/predict/video", tags=["Inference"])
def predict_video(
    file: UploadFile = File(...),
    conf: float = Query(0.5, ge=0.0, le=1.0),
    iou: float = Query(0.45, ge=0.0, le=1.0),
    frame_skip: int = Query(1, ge=1, le=30),
):
    """Poori video process karke annotated mp4 banata hai (CPU pe slow ho sakta hai)."""
    ensure_model_loaded()
    tmp_in = RESULTS_DIR / f"in_{uuid.uuid4().hex}_{Path(file.filename or 'video.mp4').name}"
    with open(tmp_in, "wb") as f:
        shutil.copyfileobj(file.file, f)

    cap = cv2.VideoCapture(str(tmp_in))
    if not cap.isOpened():
        tmp_in.unlink(missing_ok=True)
        raise HTTPException(400, "Video open nahi ho saki.")

    fps = cap.get(cv2.CAP_PROP_FPS) or 25
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    out_path = RESULTS_DIR / f"{uuid.uuid4().hex}.mp4"
    writer = cv2.VideoWriter(str(out_path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (w, h))

    counts: dict = {}
    idx = total = 0
    last = None
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if idx % frame_skip == 0:
                with model_lock:
                    r = model.predict(source=frame, conf=conf, iou=iou, verbose=False)[0]
                last = r.plot()
                for c in r.boxes.cls.cpu().numpy().astype(int):
                    n = model.names[int(c)]
                    counts[n] = counts.get(n, 0) + 1
                    total += 1
            writer.write(last if last is not None else frame)
            idx += 1
    finally:
        cap.release()
        writer.release()
        tmp_in.unlink(missing_ok=True)

    final = _to_browser_mp4(out_path)
    cleanup_results()
    return JSONResponse({
        "filename": file.filename,
        "frames_processed": idx,
        "total_detections": total,
        "class_counts": counts,
        "annotated_video_url": f"/results/{final.name}",
    })


@app.get("/results/{filename}", tags=["Results"])
def get_result_file(filename: str):
    path = (RESULTS_DIR / Path(filename).name)
    if not path.exists():
        raise HTTPException(404, "File nahi mili.")
    return FileResponse(path)


# Frontend (sabse last mein mount karo taake API routes override na hon)
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
