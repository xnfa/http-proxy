/**
 * High-performance HTTP/HTTPS Forward Proxy Server
 * Built with Bun for low latency and high throughput
 */

const PROXY_PORT = parseInt(process.env.PROXY_PORT || "3089");
const ENABLE_LOGGING = process.env.PROXY_LOG !== "false";

interface PendingConnection {
  buffer: Buffer;
  targetSocket: ReturnType<typeof Bun.connect> | null;
  isConnectTunnel: boolean;
  tunnelEstablished: boolean;
  startTime: number;
  clientIp: string;
}

interface RequestLog {
  timestamp: string;
  clientIp: string;
  method: string;
  target: string;
  status: number;
  duration: number;
  bytes?: number;
}

/**
 * Format and output request log
 */
function logRequest(log: RequestLog): void {
  if (!ENABLE_LOGGING) return;

  const statusColor =
    log.status >= 500
      ? "\x1b[31m" // red
      : log.status >= 400
      ? "\x1b[33m" // yellow
      : log.status >= 300
      ? "\x1b[36m" // cyan
      : "\x1b[32m"; // green

  const reset = "\x1b[0m";
  const dim = "\x1b[2m";

  const bytesStr = log.bytes !== undefined ? ` ${formatBytes(log.bytes)}` : "";
  const durationStr = `${log.duration}ms`;

  console.log(
    `${dim}${log.timestamp}${reset} ${log.clientIp} ${log.method.padEnd(
      7
    )} ${statusColor}${log.status}${reset} ${durationStr.padStart(6)} ${
      log.target
    }${bytesStr}`
  );
}

/**
 * Format bytes to human readable string
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Get formatted timestamp
 */
function getTimestamp(): string {
  const now = new Date();
  return now.toISOString().replace("T", " ").slice(0, 19);
}

// Store pending data for each socket
const pendingConnections = new WeakMap<object, PendingConnection>();

/**
 * Parse HTTP request from raw data
 */
function parseHttpRequest(data: Buffer): {
  method: string;
  url: string;
  httpVersion: string;
  headers: Map<string, string>;
  headerEndIndex: number;
} | null {
  const str = data.toString("utf8");
  const headerEnd = str.indexOf("\r\n\r\n");
  if (headerEnd === -1) return null;

  const headerSection = str.slice(0, headerEnd);
  const lines = headerSection.split("\r\n");
  const requestLine = lines[0];
  const parts = requestLine.split(" ");

  if (parts.length < 3) return null;

  const [method, url, httpVersion] = parts;
  const headers = new Map<string, string>();

  for (let i = 1; i < lines.length; i++) {
    const colonIndex = lines[i].indexOf(":");
    if (colonIndex > 0) {
      const key = lines[i].slice(0, colonIndex).trim().toLowerCase();
      const value = lines[i].slice(colonIndex + 1).trim();
      headers.set(key, value);
    }
  }

  return {
    method,
    url,
    httpVersion,
    headers,
    headerEndIndex: headerEnd + 4,
  };
}

/**
 * Parse target host and port from URL or Host header
 */
function parseTarget(
  method: string,
  url: string,
  headers: Map<string, string>
): { hostname: string; port: number; path: string } | null {
  if (method === "CONNECT") {
    // CONNECT host:port
    const [hostname, portStr] = url.split(":");
    return {
      hostname,
      port: parseInt(portStr) || 443,
      path: "",
    };
  }

  // HTTP request with absolute URL: GET http://example.com/path
  if (url.startsWith("http://") || url.startsWith("https://")) {
    try {
      const parsed = new URL(url);
      return {
        hostname: parsed.hostname,
        port:
          parseInt(parsed.port) || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
      };
    } catch {
      return null;
    }
  }

  // Relative URL with Host header
  const host = headers.get("host");
  if (!host) return null;

  const [hostname, portStr] = host.split(":");
  return {
    hostname,
    port: parseInt(portStr) || 80,
    path: url,
  };
}

/**
 * Build HTTP request to forward to target server
 */
function buildForwardRequest(
  method: string,
  path: string,
  httpVersion: string,
  headers: Map<string, string>,
  body: Buffer
): Buffer {
  const lines: string[] = [];
  lines.push(`${method} ${path || "/"} ${httpVersion}`);

  // Forward headers, removing proxy-specific ones
  const skipHeaders = new Set([
    "proxy-connection",
    "proxy-authorization",
    "connection",
  ]);

  for (const [key, value] of headers) {
    if (!skipHeaders.has(key)) {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push("Connection: close");
  lines.push("");
  lines.push("");

  const headerBuffer = Buffer.from(lines.join("\r\n"));
  return Buffer.concat([headerBuffer, body]);
}

/**
 * Handle CONNECT tunnel - establish TCP connection to target
 */
async function handleConnect(
  clientSocket: any,
  hostname: string,
  port: number
): Promise<void> {
  const state = pendingConnections.get(clientSocket);
  if (!state) return;

  const target = `${hostname}:${port}`;
  let totalBytes = 0;

  try {
    const targetSocket = await Bun.connect({
      hostname,
      port,
      socket: {
        data(socket, data) {
          // Forward data from target to client
          totalBytes += data.byteLength;
          try {
            clientSocket.write(data);
          } catch {
            socket.end();
          }
        },
        open(socket) {
          // Send 200 Connection Established to client
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          state.tunnelEstablished = true;

          logRequest({
            timestamp: getTimestamp(),
            clientIp: state.clientIp,
            method: "CONNECT",
            target,
            status: 200,
            duration: Date.now() - state.startTime,
          });
        },
        close() {
          try {
            clientSocket.end();
          } catch {}
        },
        error(socket, error) {
          console.error(`[CONNECT] Target error ${target}:`, error.message);
          try {
            clientSocket.end();
          } catch {}
        },
        connectError(socket, error) {
          logRequest({
            timestamp: getTimestamp(),
            clientIp: state.clientIp,
            method: "CONNECT",
            target,
            status: 502,
            duration: Date.now() - state.startTime,
          });
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.end();
          } catch {}
        },
      },
    });

    state.targetSocket = Promise.resolve(targetSocket);
  } catch (error: any) {
    logRequest({
      timestamp: getTimestamp(),
      clientIp: state.clientIp,
      method: "CONNECT",
      target,
      status: 502,
      duration: Date.now() - state.startTime,
    });
    try {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.end();
    } catch {}
  }
}

/**
 * Handle HTTP proxy request - forward request and return response
 */
async function handleHttpProxy(
  clientSocket: any,
  method: string,
  path: string,
  httpVersion: string,
  headers: Map<string, string>,
  body: Buffer,
  hostname: string,
  port: number
): Promise<void> {
  const state = pendingConnections.get(clientSocket);
  const target = `${hostname}:${port}${path}`;
  let totalBytes = 0;
  let responseStatus = 0;
  let firstResponse = true;

  try {
    const requestBuffer = buildForwardRequest(
      method,
      path,
      httpVersion,
      headers,
      body
    );

    await Bun.connect({
      hostname,
      port,
      socket: {
        data(socket, data) {
          totalBytes += data.byteLength;

          // Parse status code from first response chunk
          if (firstResponse) {
            firstResponse = false;
            const responseStr = Buffer.from(data).toString("utf8");
            const statusMatch = responseStr.match(/HTTP\/\d\.\d\s+(\d+)/);
            if (statusMatch) {
              responseStatus = parseInt(statusMatch[1]);
            }
          }

          // Forward response from target to client
          try {
            clientSocket.write(data);
          } catch {
            socket.end();
          }
        },
        open(socket) {
          // Send the request to target
          socket.write(requestBuffer);
        },
        close() {
          // Log when connection closes (response complete)
          if (state) {
            logRequest({
              timestamp: getTimestamp(),
              clientIp: state.clientIp,
              method,
              target,
              status: responseStatus || 200,
              duration: Date.now() - state.startTime,
              bytes: totalBytes,
            });
          }
          try {
            clientSocket.end();
          } catch {}
        },
        error(socket, error) {
          console.error(
            `[HTTP] Target error ${hostname}:${port}:`,
            error.message
          );
          if (state) {
            logRequest({
              timestamp: getTimestamp(),
              clientIp: state.clientIp,
              method,
              target,
              status: 502,
              duration: Date.now() - state.startTime,
            });
          }
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.end();
          } catch {}
        },
        connectError(socket, error) {
          if (state) {
            logRequest({
              timestamp: getTimestamp(),
              clientIp: state.clientIp,
              method,
              target,
              status: 502,
              duration: Date.now() - state.startTime,
            });
          }
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.end();
          } catch {}
        },
      },
    });
  } catch (error: any) {
    if (state) {
      logRequest({
        timestamp: getTimestamp(),
        clientIp: state.clientIp,
        method,
        target,
        status: 502,
        duration: Date.now() - state.startTime,
      });
    }
    try {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.end();
    } catch {}
  }
}

// Start the TCP server for proxy
const server = Bun.listen({
  hostname: "0.0.0.0",
  port: PROXY_PORT,
  socket: {
    data(socket, data) {
      let state = pendingConnections.get(socket);

      if (!state) {
        state = {
          buffer: Buffer.alloc(0),
          targetSocket: null,
          isConnectTunnel: false,
          tunnelEstablished: false,
          startTime: Date.now(),
          clientIp: socket.remoteAddress || "unknown",
        };
        pendingConnections.set(socket, state);
      }

      // If tunnel is established, forward data directly
      if (state.tunnelEstablished && state.targetSocket) {
        Promise.resolve(state.targetSocket).then((target) => {
          if (target) {
            try {
              (target as any).write(data);
            } catch {}
          }
        });
        return;
      }

      // Accumulate data until we have complete headers
      state.buffer = Buffer.concat([state.buffer, Buffer.from(data)]);

      const parsed = parseHttpRequest(state.buffer);
      if (!parsed) return; // Wait for more data

      const target = parseTarget(parsed.method, parsed.url, parsed.headers);
      if (!target) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.end();
        return;
      }

      const body = state.buffer.slice(parsed.headerEndIndex);

      if (parsed.method === "CONNECT") {
        state.isConnectTunnel = true;
        handleConnect(socket, target.hostname, target.port);
      } else {
        handleHttpProxy(
          socket,
          parsed.method,
          target.path,
          parsed.httpVersion,
          parsed.headers,
          body,
          target.hostname,
          target.port
        );
      }
    },

    open(socket) {
      // Initialize state for new connection
      pendingConnections.set(socket, {
        buffer: Buffer.alloc(0),
        targetSocket: null,
        isConnectTunnel: false,
        tunnelEstablished: false,
        startTime: Date.now(),
        clientIp: socket.remoteAddress || "unknown",
      });
    },

    close(socket) {
      const state = pendingConnections.get(socket);
      if (state?.targetSocket) {
        Promise.resolve(state.targetSocket).then((target) => {
          if (target) {
            try {
              (target as any).end();
            } catch {}
          }
        });
      }
      pendingConnections.delete(socket);
    },

    error(socket, error) {
      console.error("[Proxy] Client socket error:", error.message);
    },

    drain(socket) {
      // Handle backpressure - socket is ready for more data
    },
  },
});

console.log(`🚀 HTTP Proxy Server running on port ${PROXY_PORT}`);
console.log(
  `   Use: curl -x http://localhost:${PROXY_PORT} http://example.com`
);
console.log(
  `   HTTPS: curl -x http://localhost:${PROXY_PORT} https://example.com`
);

// Memory monitoring
const MEMORY_CHECK_INTERVAL = 60 * 1000; // 1 minute
const memoryHistory: number[] = [];
const MAX_HISTORY_SIZE = 10; // Keep last 10 readings

function checkMemory(): void {
  const memUsage = process.memoryUsage();
  const heapUsedMB = memUsage.heapUsed / (1024 * 1024);
  const heapTotalMB = memUsage.heapTotal / (1024 * 1024);
  const rssMB = memUsage.rss / (1024 * 1024);

  memoryHistory.push(heapUsedMB);
  if (memoryHistory.length > MAX_HISTORY_SIZE) {
    memoryHistory.shift();
  }

  // Check for potential memory leak (consistent growth over time)
  let leakWarning = "";
  if (memoryHistory.length >= 5) {
    const recentGrowth = memoryHistory.slice(-5);
    const isGrowing = recentGrowth.every(
      (val, i, arr) => i === 0 || val > arr[i - 1]
    );
    const growthRate =
      ((recentGrowth[recentGrowth.length - 1] - recentGrowth[0]) /
        recentGrowth[0]) *
      100;

    if (isGrowing && growthRate > 20) {
      leakWarning = ` \x1b[31m⚠️  Potential memory leak detected! Growth: +${growthRate.toFixed(
        1
      )}% over ${recentGrowth.length} min\x1b[0m`;
    } else if (isGrowing && growthRate > 10) {
      leakWarning = ` \x1b[33m⚠️  Memory growing: +${growthRate.toFixed(
        1
      )}% over ${recentGrowth.length} min\x1b[0m`;
    }
  }

  const dim = "\x1b[2m";
  const reset = "\x1b[0m";
  const cyan = "\x1b[36m";

  console.log(
    `${dim}${getTimestamp()}${reset} ${cyan}[MEMORY]${reset} Heap: ${heapUsedMB.toFixed(
      1
    )}MB / ${heapTotalMB.toFixed(1)}MB | RSS: ${rssMB.toFixed(
      1
    )}MB${leakWarning}`
  );
}

// Start memory monitoring
setInterval(checkMemory, MEMORY_CHECK_INTERVAL);
console.log(
  `📊 Memory monitoring enabled (every ${MEMORY_CHECK_INTERVAL / 1000}s)`
);
