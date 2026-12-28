## SRVPro
一个YGOPro服务器。

现用于[萌卡](https://mycard.moe/)，[YGOPro 233服](https://ygo233.com/)和[YGOPro Koishi服](http://koishi.222diy.gdn/)。

### 支持功能
* Linux上运行
* Windows上运行
* 玩家输入同一房名约战
* 玩家不指定房间名，自动匹配在线玩家
* 房间列表json
* 广播消息
* 召唤台词
* 先行卡一键更新
* WindBot在线AI
* 萌卡用户登陆
* 竞赛模式锁定玩家卡组
* 竞赛模式后台保存录像
* 竞赛模式自动加时赛系统（规则可调）
  * 0 正常加时赛规则
  * 1 YGOCore战队联盟第十二届联赛使用规则
  * 2 正常加时赛规则 + 1胜规则
  * 3 2018年7月适用的OCG/TCG加时赛规则
* 断线重连

### 不支持功能
* 在线聊天室

### 使用方法
* 可参考[wiki](https://github.com/moecube/srvpro/wiki)安装
* 手动安装：
  * `git clone https://github.com/moecube/srvpro.git`
  * `cd srvpro`
  * `npm install`
  * 安装修改后的YGOPro服务端：https://github.com/moecube/ygopro/tree/server
* `node ygopro-server.js`即可运行
* 简易的控制台在 http://srvpro.ygo233.com/dashboard.html 或 http://srvpro-cn.ygo233.com/dashboard.html
* 使用本项目的Docker镜像: https://hub.docker.com/r/mycard/ygopro-server/

  * 镜像标签
    * `mycard/ygopro-server:latest`: 完整镜像
    * `mycard/ygopro-server:lite`: 基本镜像，云录像和人机对战功能需要配合`redis`和`nanahira/windbot`这两个镜像使用。

  * 端口
    * `7911`: YGOPro端口
    * `7922`: 管理后台端口
    * `7923`: 管理后台和房间列表的HTTPS端口（`modules.http.ssl.enabled`，默认关闭）

  * 数据卷
    * `/ygopro-server/config`: SRVPro配置文件数据卷
    * `/ygopro-server/ygopro/expansions`: YGOPro额外卡片数据卷
    * `/ygopro-server/decks`: 竞赛模式卡组数据卷
    * `/ygopro-server/replays`: 竞赛模式录像数据卷

  * 若使用竞赛模式启动服务器，建议把启动命令修改为`pm2-docker start /ygopro-server/data/pm2-docker-tournament.json`。

  * 减少卡顿的开关，都默认关闭，在`config/config.json`里打开后重启容器：
    * `modules.spawn_helper`：由镜像自带的spawn-helper开房。把`enabled`设为`true`，`helper_socket`设为`/run/srvpro-spawn-helper/ygopro-server.sock`。日志出现`SPAWN HELPER CONNECTED`即生效。
    * `modules.http.ssl.worker`：HTTPS端口（含房间列表推送）放到独立线程，需要`modules.http.ssl.enabled`已打开。日志出现`https worker listening`即生效。

### 高级功能
* 待补充说明
* 简易的先行卡更新控制台在 http://srvpro.ygo233.com/pre-dashboard.html 或 http://srvpro-cn.ygo233.com/pre-dashboard.html
* spawn-helper：由一个独立的小进程开房，srvpro 不再每开一间房就 fork 自己（内存大时每次会卡住几百毫秒）。仅 Linux，见 [spawn-helper/README.md](spawn-helper/README.md)
* 直接装在 Linux 上、人比较多的服务器，减少卡顿和内存上涨的几项设置见 [docs/linux-host.md](docs/linux-host.md)

### 开发计划
* 重做CTOS和STOC部分
* 模块化附加功能
  * 房名代码
  * 随机对战
  * 召唤台词
  * WindBot
  * 云录像
  * 比赛模式
  * 先行卡更新
* 用户账号系统和管理员账号系统
* 云录像更换存储方式

### TODO
* refactoring CTOS and STOC
* change features to modules
  * room name parsing
  * random duel
  * summon dialogues
  * WindBot
  * cloud replay
  * tournament mode
  * expansions updater
* user and admin account system
* new database for cloud replay

### License
SRVPro

Copyright (C) 2013-2018  MoeCube Team

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
