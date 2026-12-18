@echo off
setlocal
chcp 65001 >nul
title Antigravity CLI + External Models

set "SCRIPT_DIR=%~dp0"
set "PROXY_JS=%SCRIPT_DIR%agy-nvidia-proxy.js"
set "SETTINGS_JSON=%SCRIPT_DIR%agy-external-settings.json"

echo ============================================
echo  Antigravity CLI with external models
echo  (NVIDIA NIM / SandBase / OpenRouter / ...)
echo ============================================
echo.

REM --- Resolve the API key (from opencode auth.json, or NVIDIA_API_KEY env) ---
for /f "usebackq delims=" %%k in (`powershell -NoProfile -Command "$j=@(); foreach($p in @(\"$env:USERPROFILE\.local\share\opencode\auth.json\",\"$env:USERPROFILE\.config\opencode\auth.json\")){ try { $j=Get-Content -Raw $p | ConvertFrom-Json; if($j.nvidia.key){ Write-Output $j.nvidia.key; break } } catch {} }"`) do set "API_KEY=%%k"

if "%API_KEY%"=="" (
    echo ERROR: No NVIDIA API key found.
    echo   - Create an entry named "nvidia" in ~/.local/share/opencode/auth.json
    echo     { "nvidia": { "type": "api", "key": "nvapi-..." } }
    echo   - or set the NVIDIA_API_KEY environment variable.
    echo.
    pause
    exit /b 1
)
echo [OK] API key found.
echo.

REM --- Make sure the local proxy is running on port 34568 ---
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 34568 -State Listen -ErrorAction SilentlyContinue; if (-not $c) { Start-Process -FilePath 'node' -ArgumentList '%PROXY_JS%' -WindowStyle Hidden -RedirectStandardOutput \"$env:USERPROFILE\.antigravity-bridge\agy-nvidia-proxy.out.log\" -RedirectStandardError \"$env:USERPROFILE\.antigravity-bridge\agy-nvidia-proxy.err.log\"; Start-Sleep 2 }; try { (Invoke-RestMethod 'http://127.0.0.1:34568/_health' -TimeoutSec 5).ok } catch { $false }"
if errorlevel 1 goto fail

echo [OK] Proxy running at http://127.0.0.1:34568
echo.

REM --- Launch agy with the external models ---
set GEMINI_API_KEY=%API_KEY%
set GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:34568

echo Models available via /model:
echo   - Nemotron Super VL (NVIDIA)
echo   - Nemotron 3 Ultra (NVIDIA)
echo   - Qwen4 35B (NVIDIA)
echo   - DeepSeek V4 Flash (SandBase)
echo.
echo Tip: agy --settings "%SETTINGS_JSON%" --model "Nemotron Super VL (NVIDIA)"
echo.

agy --settings "%SETTINGS_JSON%" %*
goto end

:fail
echo ERROR: proxy did not respond. Make sure Node.js is installed and on PATH.
pause
exit /b 1

:end
pause
