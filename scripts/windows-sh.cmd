@echo off
rem Runs a just recipe line with the bash of Git for Windows, so `just` works
rem from PowerShell or cmd, where there is no `sh`. The Justfiles use it via
rem `set windows-shell`. Git for Windows ships bash next to git.exe.
setlocal
set "GITBASH="
for /f "delims=" %%G in ('where git 2^>nul') do if not defined GITBASH if exist "%%~dpG..\bin\bash.exe" set "GITBASH=%%~dpG..\bin\bash.exe"
if not defined GITBASH (
  echo Git for Windows was not found on PATH. Install it from https://git-scm.com or run just from Git Bash. 1>&2
  exit /b 127
)
"%GITBASH%" %*
exit /b %ERRORLEVEL%
