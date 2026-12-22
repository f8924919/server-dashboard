エージェント 0.1.1 が送っていた形(inode、スワップ、`clock_synced`、`auto_updates`、`logins`、`network` が無い)。
Worker が古いエージェントの本文を受け付け、「未収集」と「不明」として扱うことを確かめるために残す。
エージェント(Go)のテストは読まない(今の形は親のディレクトリの fixture)。
