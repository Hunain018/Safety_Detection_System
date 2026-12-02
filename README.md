# SafetyVision — PPE Detection (FastAPI + HTML/CSS/JS)

## Run
```bash
pip install -r requirements.txt
cd backend
uvicorn main:app --reload --host 0.0.0.0 --port 8000
```
Browser mein kholo: **http://localhost:8000**  (API docs: /docs)

## Structure
```
backend/main.py            FastAPI: /health /predict/frame /predict/image /predict/video ...
backend/weights/best.onnx  aapka model
frontend/                  index.html + style.css + app.js  (backend khud serve karta hai)
```

## Features
- Image / Video / Webcam tabs, drag & drop, clipboard paste
- Boxes browser mein canvas par draw hote hain -> confidence slider, class show/hide instant
- `NO-*` classes auto "violation" (⚠ toggle se badal sakte ho) + alert banner + optional beep
- Live session stats, violation log, compliance %
- Snapshot PNG, JSON export, server-side full video render + download

## Config
- `MODEL_PATH=/path/best.onnx` env var se model badlo
- `CLASS_NAMES="a,b,c"` agar model mein names na hon
- Frontend alag host par ho to: `index.html?api=http://SERVER:8000`
- Webcam ke liye `localhost` ya HTTPS zaroori hai
