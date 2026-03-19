#!/bin/bash
export LD_LIBRARY_PATH=/home/runner/.nix-profile/lib:/usr/lib:/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH
exec /tmp/chromium "$@"
