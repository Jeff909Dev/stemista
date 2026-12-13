"""Errors the engine answers with: 4xx/5xx and {error, fix?} (shared/engine-api.ts)."""
from __future__ import annotations


class EngineError(Exception):
    def __init__(self, message: str, fix: str | None = None, status: int = 500):
        super().__init__(message)
        self.message = message
        self.fix = fix
        self.status = status

    def body(self) -> dict:
        return {"error": self.message, **({"fix": self.fix} if self.fix else {})}


class Canceled(Exception):
    """The job was canceled; raised inside a step at its next check."""


def not_found(what: str) -> EngineError:
    return EngineError(f"{what} not found", None, 404)


def bad_request(message: str, fix: str | None = None) -> EngineError:
    return EngineError(message, fix, 400)


def conflict(message: str, fix: str | None = None) -> EngineError:
    return EngineError(message, fix, 409)
