@echo off
setlocal
set "kit_node=node.exe"
for /f "delims=" %%I in ('git -C "%~dp0.." config --local --get fastctx.kitNode 2^>nul') do set "kit_node=%%I"
"%kit_node%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 (
  echo Node 22+ required. Set git config --local fastctx.kitNode to the absolute path of the Kit node.exe. 1>&2
  exit /b 1
)
"%kit_node%" %*
exit /b %errorlevel%
