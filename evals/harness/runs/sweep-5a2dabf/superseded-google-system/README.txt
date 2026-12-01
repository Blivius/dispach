Gemini 3.5 Flash-Lite on Google's own OpenAI-compatible endpoint, measured 2026-11-28 BEFORE the fix
that merges system messages for that host (chat-completions `keepsOneSystemMessage`). Google keeps
only the last system message, so these runs reached the model without the soul and, under NLT,
without the tool protocol (627 prompt tokens billed for a ~3,800-token request). Not a measurement
of the model or of Dispach as fixed; kept as the evidence for the fix. Superseded by the re-run.
