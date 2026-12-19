@echo off
node --require "%~dp0ia-locale-hook.cjs" "%APPDATA%\npm\node_modules\omp-t3\bin\omp-t3" %*
