@echo off
setlocal
pushd "%~dp0"

set "PYTHON=%~dp0engine\.venv\Scripts\python.exe"
if not exist "%PYTHON%" (
    echo Local environment not found: engine\.venv\Scripts\python.exe
    echo Run the setup commands in README.md first.
    pause
    popd
    exit /b 1
)

netstat -ano -p tcp | findstr /R /C:":8765 .*LISTENING" >nul
if not errorlevel 1 (
    "%PYTHON%" "%~dp0engine\probe_service.py"
    if not errorlevel 1 (
        echo The local OpenL demo is already running. Opening it in your browser.
        start "" "http://127.0.0.1:8765/"
        popd
        exit /b 0
    )
    echo Port 8765 is in use, but the OpenL demo could not be identified.
    echo Check the process using the port before retrying.
    pause
    popd
    exit /b 1
)

echo Starting the local demo at http://127.0.0.1:8765/
"%PYTHON%" -u "%~dp0server.py" --open-browser
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
    echo The local service stopped with an error. Check the message above.
    pause
)
popd
exit /b %RESULT%
