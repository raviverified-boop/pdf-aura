PDFAura Wireless Print — Windows 11 setup package
=================================================

WHAT THIS BUILD DOES
- Phone uploads one supported file to PDFAura while the print server is ON.
- The Windows agent polls the server and sends the job directly to the selected
  Windows-installed printer through SumatraPDF (no Windows print dialog).
- The agent checks Windows for an available printer before claiming a queued job.
- If no printer is available, the job remains queued on the server.
- The agent is configured to start at Windows sign-in by install.ps1.

IMPORTANT LIMITS
- A printer brand/model is not hard-coded. The printer must still have its
  Windows driver installed and be visible to Windows.
- Silent PDF/image printing requires SumatraPDF. DOC/DOCX conversion requires
  LibreOffice. The current ZIP contains the agent and setup scripts, not those
  third-party binaries. Add correctly licensed binaries to the components
  folder before building a self-contained installer, or install them separately.
- A successful print command means the Windows print engine accepted/spooled
  the job; it cannot prove that paper physically came out.
- No physical printer is available in this development environment, so actual
  printer output has not been tested.

SETUP
1. Set PRINT_TOKEN and PRINT_AGENT_KEY as environment variables in Render.
   Use a long random permanent PRINT_TOKEN. Keep PRINT_AGENT_KEY secret.
2. Place SumatraPDF.exe at:
   C:\Program Files\PDFAura\components\SumatraPDF.exe
3. For DOC/DOCX, place LibreOffice at:
   C:\Program Files\PDFAura\components\LibreOffice\program\soffice.exe
4. Run install.ps1 as Administrator on the Windows PC.
5. Enter https://pdfaura.in and the same PRINT_AGENT_KEY used in Render.
6. The setup creates a scheduled task to start the agent at user logon.
7. Test with a small non-sensitive file before real customer use.

The existing website/server code must be deployed separately after backup and
review. Do not replace the production server.js until Render environment
variables are configured and the routes have been tested.
