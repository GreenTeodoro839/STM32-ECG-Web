"""ASGI entry point (``uvicorn app.main:app``)."""

from __future__ import annotations

import logging

from .api import create_app
from .config import Settings

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
)

settings = Settings.load()
app = create_app(settings)


def main() -> None:  # pragma: no cover - convenience for local debugging
    import uvicorn

    uvicorn.run(
        app,
        host=settings.http_host,
        port=settings.http_port,
        log_level="info",
    )


if __name__ == "__main__":  # pragma: no cover
    main()
