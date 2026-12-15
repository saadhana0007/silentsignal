"""Vercel entry point: Vercel's FastAPI support looks for `app` in a top-level app.py.
Locally, run `uvicorn backend.main:app` as before."""
from backend.main import app  # noqa: F401
