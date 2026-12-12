# ADR-0007：发布流程：GitHub Actions 驱动

- 状态：Accepted（2026-10-31）
- 相关：`.github/workflows/release.yml`、`.github/workflows/ci.yml`、`.github/RELEASE_TEMPLATE.md`、`.github/PRERELEASE_BODY.md`、`docs/releases/`、ADR-0006

## Context

手工发布要改 manifest、构建、打 tag、写正文、发布，每一步都能漏。npm 发布不可逆，漏了正文或发错产物没法回头。流程照 dsh-git-panel 的 ADR-0019 / ADR-0021，已经在那边稳定运行。

## Decision

- **CI**（`ci.yml`）：push 到 main、每个 PR、手动触发时，在 Node 24.x 上跑 `pnpm install --frozen-lockfile` → typecheck → 单测 → 构建、打包与 `assert-pack`。发布工作流同样使用 Node 24.x，与当前 `engines.node >=24.22.3` 的基线一致。
- **发布**（`release.yml`）：push 到 main 且改动 `package.json`，或手动触发。
  - `package.json` 带 `"private": true` 时什么都不做。首次正式发布前删掉这一行。
  - 版本号含 `-`（`0.1.0-rc.1`）是预发布：只建 GitHub prerelease 并附 tgz，不发 npm。
  - 纯 semver 是正式版：先 `npm publish --provenance`，再建稳定 Release 并附同一个 tgz。
  - 顺序：状态检查 → 正文检查 → 门禁（`pnpm verify`、构建、打包、`assert-pack`）→ 打 tag → 〔正式版〕npm publish → Release。npm 是唯一不可逆的一步，排在 tag 之后、Release 之前。
  - 幂等可重跑：npm 已有该版本、远端已有 tag、已有 Release 时相应步骤跳过；稳定 Release 的正文按文件刷新。已有 tag 必须先解析到 Commit（annotated tag 取 peeled Commit）并与 checkout HEAD 一致，查远端失败不当作 tag 缺失；不一致就停止，不给旧 tag 附上新来源的包。正式版补发 Release 时，构建出的 tgz 还须匹配已发布 npm 包的 `dist.integrity`；不一致或缺少完整性证据就停止，不静默替换原产物。创建 tag 与发布前再次核验来源，防止状态检查后远端改变。
- **正文**：正式版的 `docs/releases/v<版本>.md` 随发版提交入库，格式以 `.github/RELEASE_TEMPLATE.md` 为唯一来源（四段双语 + compare 链接）。文件缺失时在门禁之前失败。预发布用 `.github/PRERELEASE_BODY.md` 的固定说明建页，正文发布后用 `gh release edit` 补，不入库。
- npm 认证优先 Trusted Publishing（OIDC）；退回 `NPM_TOKEN` 时用只限本包、只能 publish 的 granular token。

### Trusted Publishing 的登记

- npm 只允许给**已经存在**的包登记 trusted publisher（`npm trust` 把「包必须已在 registry 上」写成前置条件，网站上也只有包的设置页里才有这一节）。所以首次正式发布拿不到 OIDC：先用 token（或本机 `npm login`）把 0.1.0 发出去，之后的版本才走 OIDC。
- 登记命令（npm >= 11.15，账号需开 2FA，会走一次 2FA 确认）：

  ```bash
  npm trust github dsh-privacy-gateway \
    --repo xbzbing/dsh-privacy-gateway --file release.yml --allow-publish
  ```

  在网站上登记时，「Allowed actions」必须勾上 **npm publish**：2026-09-03 之后新建的配置默认只允许 `npm stage publish`，不勾就发不出去。
- 新建的配置要在 2 天内完成一次成功的 publish 才算验证通过，否则失效。所以登记放在一次发版之前做，别提前几周配好。
- 验证通过后删掉仓库的 `NPM_TOKEN` secret，并把包设置里的 Publishing access 改成「要求 2FA 且禁用 token」。
- npm >= 11.5.1 在 `id-token: write` 下会先换 OIDC token 再发版，OIDC 一旦可用就优先于 `NPM_TOKEN`；换不到（没登记或权限不对）才退回 token。
- 去掉 `NPM_TOKEN` 之后，用 `gh workflow run release.yml -f check=true` 跑一次 `oidc-check`：它只让 `npm publish --dry-run` 去换一次 OIDC token，不上传任何东西。绿了说明登记与这份 workflow 对得上（包名、仓库、文件名、无 environment、允许 `npm publish`）；红了说明下一次真实发版会失败，先修登记。

## Consequences

- 发版由人发起（`pnpm version <v> --no-git-tag-version` + 正文 + 推 main），之后全部由 workflow 完成，不要手工在 main 上打 tag。
- workflow 需要 `contents: write`（打 tag、建 Release）与 `id-token: write`（provenance / OIDC）。
- 前提：仓库在 GitHub 上（`xbzbing/dsh-privacy-gateway`，与 `package.json` 的 `repository` 一致，provenance 要求两者匹配），并在 npmjs.com 登记 trusted publisher 或配置 `NPM_TOKEN`。
- 在网页上手改稳定 Release 正文而不改文件，下次重跑会被文件覆盖；文件是唯一来源。

## 补充（2026-11-29）：改了 package.json 但没升版本，不该失败

`release.yml` 以「push 到 main 且改动 `package.json`」为触发条件，任何一次 manifest 编辑都会进这条流水线，不只是版本号。把 `devDependencies` 对齐宿主那次提交就踩到了：版本仍是 0.4.1，`v0.4.1` 早已打在更早的提交上，上文「已有 tag 必须与 checkout HEAD 一致」于是判定不一致，整条 release 运行变红——而这次推送本来没有东西可发。

规则要防的是「给旧 tag 附上新来源的包」，所以状态检查处仍要核验；但这种情况的正确动作是**不发**，不是**失败**。`release-source.mjs tag` 现在把远端回答分成三种：`done`（tag 就指向本次检出）、`absent`（还没打，本次就是要打）、`elsewhere`（这个版本已经打在别的提交上）。前两种照旧往下走；`elsewhere` 在状态步骤写一条 notice 并置 `skip=true`，门禁、打 tag、发布、建 Release 全部跳过，运行是绿的，日志说明「改了 manifest 没升版本，没有要发的」。

其余核验不放宽：`published-tag` 模式（npm publish 与 `gh release create` 之前）缺 tag 或指向别处一律停止；`Tag` 步骤里如果 tag 在这期间出现在别的提交上，也停止而不是重打。测试覆盖三种状态、工作流里的跳过与停止两条分支，以及一个真实 annotated tag 的本地仓库端到端用例（`tag=done` → 后一个提交 → `tag=elsewhere`）。
