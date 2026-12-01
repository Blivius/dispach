# Kimi K3.1 Pro NLT, stopped by a full disk

The first attempt at `nlt.kimi-k3.1-pro` exited 1 at 99 of 125 rows on 2026-11-29: the Docker VM's disk was
full (98%), so a turn failed with `harness error: database or disk is full` and the container could not be
reset. Only this arm was affected. Repeats 1-3 (75 rows) were complete and are kept in the arm; repeats 4
and 5 were re-run on the same image after the disk was freed. This folder holds the attempt as it stopped.
