"""Inference engine package with optional, deferred heavy dependencies."""

__all__ = ["SingleFoldPredictor", "NORM_MEAN", "NORM_STD", "MODEL_SHA256"]


def __getattr__(name):
    if name in __all__:
        from . import engine
        return getattr(engine, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
