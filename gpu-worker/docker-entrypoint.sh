#!/bin/sh
# Enable SeedVR2 automatically when the image was built with it.
if [ -z "$SEEDVR2_DIR" ] && [ -f /opt/seedvr2/inference_cli.py ]; then
  export SEEDVR2_DIR=/opt/seedvr2
fi
exec python /app/worker.py "$@"
