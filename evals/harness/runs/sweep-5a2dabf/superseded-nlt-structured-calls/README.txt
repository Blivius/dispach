Superseded NLT rows: structured tool calls dropped under the NLT dialect.

Mistral's API (and, 6 times, gpt-oss-20b's provider) returned `tool_calls` even though an NLT
request declares no tools. The NLT dialect read only the reply text, so each such call was dropped
and the turn ended as an empty reply with nothing reported (hard rule 8). Mistral Large 4 scored
18/125 this way with the right tool and arguments in nearly every case.

Fixed in packages/core/src/tools/dialect/nlt.ts (`withStructuredCalls`): a structured call is
written as the ACTION block it stands for, parsed, and replayed as that block. Both jobs were
rerun on bench-runtime:nlt-calls; the rows beside this folder replace these.
