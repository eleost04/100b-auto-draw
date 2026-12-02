# 1 in 100 Billion · 连抽助手

给 [100bcards.com](https://100bcards.com/)（1 in 100 Billion）做的油猴脚本：批量开包、极速跳过演出、出货统计、抽到 SSR/UR 自动放慢、市场自动 / 强行领取。

## 安装

1. 装 [Tampermonkey](https://www.tampermonkey.net/)（或 Violentmonkey）
2. 点这里安装 → **[100b-auto-draw.user.js](https://raw.githubusercontent.com/eleost04/100b-auto-draw/main/100b-auto-draw.user.js)**
3. 打开 https://100bcards.com/ ，右上角出现「连抽助手」面板

## 功能

| 功能 | 说明 |
| :--- | :--- |
| 连抽 N 包 | 输入数量或点 `5 包 / 10 包 / 全部`，一键连开，进度以游戏自己的 `save.draws` 为准 |
| 极速模式 | 跳过拆包 / 逐段揭晓 / 翻页动画，每包从 ~7s 压到 ~0.4s |
| 出货统计 | N / R / SR / SSR / UR 计数 + 最近 12 张卡名 |
| SSR/UR 暂停并放慢 | 拆包瞬间就能判定这一包的稀有度，命中即关掉极速、停下连抽，让你自己慢慢看；看完回主页自动恢复极速 |
| 市场自动领取 | 每 20s 巡检，货架 / 基础包 / 金包一到点就自动领，并显示「货架 6:41 后刷新」倒计时 |
| 强行领取 | 无视冷却：重掷一批新货架、清掉基础包 5 分钟 CD、金包无视等级直接发，一轮 8 个包，可反复点 |
| 界面 | 可收起成胶囊、可拖动、位置记忆、手机浏览器适配、`Alt+B` 开始/停止 |

## 更新

- Tampermonkey 默认每 24h 检查一次 `@updateURL`；也可以在「已安装脚本」页面点「检查更新」
- 每次改动我会同步提升 `@version` 并推到本仓库

## 说明

- 所有数据都在你自己浏览器的 localStorage 里（键 `human-archive-pixel-2`），脚本不上传任何东西
- 「强行领取」会重写存档里的市场字段（`market.slot` / `claimed` / `baseAt`）并直接加包，属于改本地存档的行为；介意的话别点
- 脚本只对 `100bcards.com` 生效，`@grant none`，无外部请求
