# HTTP Proxy Server

高性能 HTTP/HTTPS 正向代理服务器，基于 [Bun](https://bun.sh) 运行时构建，实现低延迟请求转发和统一出口 IP。

## 特性

- **高性能** - 使用 Bun 原生 TCP API，零依赖，低延迟
- **HTTP 代理** - 支持 GET、POST 等所有 HTTP 方法
- **HTTPS 隧道** - 支持 CONNECT 方法建立 TCP 隧道
- **统一出口 IP** - 所有请求通过代理服务器出口
- **请求日志** - 实时记录请求详情（时间、方法、状态码、延迟、大小）
- **内存监控** - 每分钟输出内存使用情况，自动检测内存泄漏

## 快速开始

### 安装依赖

```bash
bun install
```

### 启动服务

```bash
# 生产模式
bun run start

# 开发模式（自动重载）
bun run dev
```

### 测试代理

```bash
# HTTP 请求
curl -x http://localhost:3089 http://httpbin.org/ip

# HTTPS 请求
curl -x http://localhost:3089 https://httpbin.org/ip

# POST 请求
curl -x http://localhost:3089 http://httpbin.org/post -X POST -d "key=value"
```

## 配置

通过环境变量配置：

| 变量         | 默认值 | 说明                                |
| ------------ | ------ | ----------------------------------- |
| `PROXY_PORT` | `3089` | 代理服务监听端口                    |
| `PROXY_LOG`  | `true` | 是否输出请求日志，设为 `false` 禁用 |

```bash
# 示例：指定端口并禁用日志
PROXY_PORT=8080 PROXY_LOG=false bun run start
```

## 日志格式

### 请求日志

```
2025-12-01 12:00:00 127.0.0.1 GET     200  123ms example.com:80/api 1.2KB
2025-12-01 12:00:01 127.0.0.1 CONNECT 200    5ms example.com:443
```

| 字段      | 说明                                                         |
| --------- | ------------------------------------------------------------ |
| 时间戳    | `YYYY-MM-DD HH:mm:ss` 格式                                   |
| 客户端 IP | 发起请求的客户端地址                                         |
| 方法      | HTTP 方法 (GET, POST, CONNECT 等)                            |
| 状态码    | 响应状态码（带颜色：绿色 2xx，青色 3xx，黄色 4xx，红色 5xx） |
| 延迟      | 请求耗时（毫秒）                                             |
| 目标      | 目标地址 `host:port/path`                                    |
| 大小      | 响应数据大小（仅 HTTP 请求）                                 |

### 内存监控日志

每分钟输出一次：

```
2025-12-01 12:01:00 [MEMORY] Heap: 12.3MB / 16.0MB | RSS: 45.2MB
```

内存泄漏检测：

```
# 黄色警告 - 内存增长 10-20%
[MEMORY] Heap: 25.0MB / 32.0MB | RSS: 60.0MB ⚠️ Memory growing: +15.2% over 5 min

# 红色警告 - 内存增长 > 20%
[MEMORY] Heap: 45.0MB / 64.0MB | RSS: 80.0MB ⚠️ Potential memory leak detected! Growth: +25.3% over 5 min
```

## 技术架构

```
┌─────────────┐      ┌─────────────┐      ┌─────────────┐
│   Client    │ ───▶ │   Proxy     │ ───▶ │   Target    │
│             │ ◀─── │   Server    │ ◀─── │   Server    │
└─────────────┘      └─────────────┘      └─────────────┘
                           │
                     Bun TCP Server
                     (0.0.0.0:3089)
```

### HTTP 代理流程

1. 客户端发送 HTTP 请求（如 `GET http://example.com/path`）
2. 代理解析目标地址，建立到目标服务器的连接
3. 转发请求，接收响应并返回给客户端

### HTTPS CONNECT 隧道

1. 客户端发送 `CONNECT example.com:443`
2. 代理建立到目标服务器的 TCP 连接
3. 返回 `200 Connection Established`
4. 双向透传加密数据（代理不解密）

## 应用场景

- **统一出口 IP** - 多服务共享出口，简化防火墙配置
- **请求审计** - 记录所有出站请求
- **访问控制** - 集中管理外部访问
- **调试抓包** - 查看 HTTP 请求详情

## 许可证

MIT
