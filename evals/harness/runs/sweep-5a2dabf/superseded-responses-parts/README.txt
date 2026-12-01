Superseded: the ChatGPT-plan NLT rows from the first run (Luna 65/125, Terra 44/125, Sol 119/125).

The openai-responses transport concatenated separate output text parts with no break. Over the plan
the models send their narration and the NLT ACTION block as two message items, so the reply read
"...the meeting notes.ACTION: bench__read_file" — ACTION mid-line, refused as malformed, repaired into
the same shape, failed. A transport defect, not the model's: the raw log (responseTail) shows the two
parts separately. Fixed in packages/core/src/model/openai-responses.ts (a new part opens with a
paragraph break); regression test in packages/core/test/openai-responses.test.ts, revert-checked.
The native rows are kept: tool calls there are function_call items, which this never touched.
