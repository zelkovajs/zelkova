#!/bin/sh
# The Dockerfile puts this script in place of the Chromium of the image, and it moves
# the real program to `<path>.real`. The script starts that program with one more
# `--disable-features` switch, at the end of the command line.
#
# `AcceptCHFrame` is off (#751). Google sends an ACCEPT_CH frame in the TLS handshake.
# Chromium then restarts the first request. With the proxy credentials of a context,
# the restart never reaches the network, and the page load times out.
#
# The switch is not a launch option of the gate, because `run-server` without
# `--unsafe` drops `args`. Chromium uses only the last `--disable-features` switch, so
# the list holds each feature that playwright-core turns off too. A test compares them.
#
# run-server also drops `chromiumSandbox`, so playwright-core always adds
# `--no-sandbox`. The worker sets ZELKOVA_CHROMIUM_SANDBOX to 1 when the container
# allows the sandbox (#765). The script then removes `--no-sandbox`.
if [ "$ZELKOVA_CHROMIUM_SANDBOX" = 1 ]; then
  for arg; do
    shift
    [ "$arg" = --no-sandbox ] || set -- "$@" "$arg"
  done
fi
exec "$0.real" "$@" --disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion,AcceptCHFrame
