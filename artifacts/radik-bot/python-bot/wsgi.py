"""Production WSGI entrypoint for RADIK AI BOT.

Gunicorn imports the Flask app instead of executing bot.py as a script, so
the Pocket Option connection must be initialized explicitly here.
"""

import threading

from bot import app, connect_ws, keep_alive, log


if connect_ws():
    threading.Thread(target=keep_alive, daemon=True).start()
else:
    log.error("Не удалось подключиться к Pocket Option при запуске Gunicorn")
