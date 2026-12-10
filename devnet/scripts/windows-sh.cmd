@echo off
rem Forwards to the launcher at the project root. just resolves the
rem windows-shell path from the directory it was started in, which is either
rem the project root or this component.
"%~dp0..\..\scripts\windows-sh.cmd" %*
