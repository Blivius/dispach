Second Mistral NLT attempt (120/125) on the first version of the fix. One row errored: a structured
call with unreadable JSON arguments was replayed as an empty assistant message, which Mistral refuses
with a 400. Fixed by replaying the call verbatim; the job was rerun on the rebuilt image.
