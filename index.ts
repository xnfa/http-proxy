/**
 * High-performance HTTP/HTTPS Forward Proxy Server
 * Built with Bun for low latency and high throughput
 */

const PROXY_PORT = parseInt(process.env.PROXY_PORT || "8080");

interface PendingConnection {
  buffer: Buffer;
  targetSocket: ReturnType<typeof Bun.connect> | null;
  isConnectTunnel: boolean;
  tunnelEstablished: boolean;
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

  try {
    const targetSocket = await Bun.connect({
      hostname,
      port,
      socket: {
        data(socket, data) {
          // Forward data from target to client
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
        },
        close() {
          try {
            clientSocket.end();
          } catch {}
        },
        error(socket, error) {
          console.error(
            `[CONNECT] Target error ${hostname}:${port}:`,
            error.message
          );
          try {
            clientSocket.end();
          } catch {}
        },
        connectError(socket, error) {
          console.error(
            `[CONNECT] Failed to connect ${hostname}:${port}:`,
            error.message
          );
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.end();
          } catch {}
        },
      },
    });

    state.targetSocket = Promise.resolve(targetSocket);
  } catch (error: any) {
    console.error(`[CONNECT] Error ${hostname}:${port}:`, error.message);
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
  try {
    const requestBuffer = buildForwardRequest(
      method,
      path,
      httpVersion,
      headers,
      body
    );

    const targetSocket = await Bun.connect({
      hostname,
      port,
      socket: {
        data(socket, data) {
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
          try {
            clientSocket.end();
          } catch {}
        },
        error(socket, error) {
          console.error(
            `[HTTP] Target error ${hostname}:${port}:`,
            error.message
          );
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.end();
          } catch {}
        },
        connectError(socket, error) {
          console.error(
            `[HTTP] Failed to connect ${hostname}:${port}:`,
            error.message
          );
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.end();
          } catch {}
        },
      },
    });
  } catch (error: any) {
    console.error(`[HTTP] Error ${hostname}:${port}:`, error.message);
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
