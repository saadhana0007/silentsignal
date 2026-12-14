"""Seed 4 beds with FICTIONAL patients.  Run: python -m backend.seed [--reset]"""
from __future__ import annotations

import argparse

from .db import Base, SessionLocal, engine, init_db
from .models import Bed, Patient

# All fictional. Initials + age + condition only, as a ward board would show.
PATIENTS = [
    ("1", "Mrs. K", 81, "Advanced dementia", "Non-verbal; responds to touch."),
    ("2", "Mr. D", 67, "Ventilated, ICU step-down", "Sedation weaning."),
    ("3", "Mrs. P", 88, "Hip fracture + dementia", "Post-op day 2."),
    ("4", "Mr. R", 74, "Post-stroke (left MCA), aphasic", "Right-sided weakness; cannot report pain verbally."),
]


def seed(reset: bool = False) -> None:
    if reset:
        Base.metadata.drop_all(engine)
    init_db()
    with SessionLocal() as s:
        for bed_id, name, age, condition, notes in PATIENTS:
            if s.get(Bed, bed_id) is None:
                s.add(Bed(id=bed_id, ward="Ward A"))
                s.flush()
                s.add(Patient(bed_id=bed_id, display_name=name, age=age, condition=condition, notes=notes))
        s.commit()
    print(f"Seeded {len(PATIENTS)} beds (reset={reset}).")


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--reset", action="store_true", help="drop all tables first")
    seed(p.parse_args().reset)
