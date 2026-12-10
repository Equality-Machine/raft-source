# Fork 自己的数据库步骤

`../migrate.mjs` 跑完上游的迁移后，按文件名顺序执行这里的每个 `*.sql`，每个文件一个事务，只在 `RAFT_INTERNAL` 打开时执行。

- 每次部署都会全部重跑，所以每一步都必须能重复执行：`CREATE TABLE IF NOT EXISTS`、带条件的 `UPDATE` 等。
- 不要给上游的 drizzle 迁移目录加文件：上游的编号还在往上涨，迟早撞号。
- 文件名用两位数字开头定顺序，例如 `10-servers-founder-plan.sql`。
