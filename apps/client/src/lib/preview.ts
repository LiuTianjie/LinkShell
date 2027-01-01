import type { HostStream, HostStreams } from "@linkshell/client-core";
import { Buffer } from "buffer";
import * as Device from "expo-device";
import TcpSocket from "react-native-tcp-socket";

type Server = InstanceType<typeof TcpSocket.Server>;
type Socket = InstanceType<typeof TcpSocket.Socket>;

// Port previews, like `ssh -L`: a listener on the phone's loopback carries
// each connection to the same port on the computer, through the encrypted
// channel. The WebView talks to 127.0.0.1 as if the server ran here, so the
// page, its hot-reload WebSocket and its cookies all work unchanged.

export interface Forward {
  /** The port on the computer. */
  port: number;
  /** Where the phone listens (the same number when it was free). */
  localPort: number;
  url: string;
  stop(): void;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen({ port, host: "127.0.0.1", reuseAddress: true }, () => {
      server.off("error", onError);
      const address = server.address();
      resolve(address && typeof address === "object" ? address.port : port);
    });
  });
}

/**
 * Starts forwarding `port` on the computer to the phone's loopback. Keeps
 * the port number when it's free here, so absolute `localhost:<port>` URLs
 * inside the page still resolve. Each connection is a stream of `streams`:
 * peer to peer when the computer can be reached directly, through the
 * gateway otherwise.
 */
export async function forwardPort(streams: HostStreams, port: number, options: {
  direct?: boolean;
  screen?: { token: string; html: string };
} = {}): Promise<Forward> {
  const sockets = new Set<Socket>();
  const { screen, direct } = options;

  const server = TcpSocket.createServer((socket) => {
    sockets.add(socket);
    let stream: HostStream | undefined;
    let queue: Buffer[] = [];
    let ended = false;
    let readingRequest = !!screen;
    let request = "";
    let outstanding = 0;
    let paused = false;
    // Count bytes both before proxy.open and while proxy.write RPCs are in flight.
    // TCP pause may race a few already-dispatched native data callbacks.
    const drain = (bytes: number) => {
      outstanding -= bytes;
      if (!ended && paused && outstanding < 128 * 1024) {
        paused = false;
        socket.resume();
      }
    };
    const write = (channel: HostStream, chunk: Buffer) => {
      const size = chunk.length;
      channel.write(chunk, () => drain(size));
    };
    socket.on("data", (data) => {
      if (ended) return;
      const chunk = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
      outstanding += chunk.length;
      if (outstanding > 4 * 1024 * 1024) {
        ended = true;
        socket.destroy();
        return;
      }
      if (outstanding >= 512 * 1024 && !paused) {
        paused = true;
        socket.pause();
      }
      if (stream) return write(stream, chunk);
      queue.push(chunk);
      if (!readingRequest || !screen) return;

      // Only screen connections are HTTP. Keep the original bytes, including any
      // WebSocket upgrade headers split across TCP packets, for the host.
      request += chunk.toString("latin1", 0, 8192);
      const end = request.indexOf("\r\n");
      if (end < 0 && request.length < 8192) return;
      readingRequest = false;
      const match = end > 0 && end < 8192 && /^GET \/(stream)?\?(\S+) HTTP\/1\.[01]$/.exec(request.slice(0, end));
      request = "";
      if (!match || new URLSearchParams(match[2]).get("token") !== screen.token) {
        ended = true;
        socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      } else if (match[1] === "stream") {
        openStream();
      } else {
        ended = true;
        const length = Buffer.byteLength(screen.html, "utf8");
        socket.end("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: " + length + "\r\n\r\n" + screen.html);
      }
    });
    socket.on("close", () => {
      ended = true;
      sockets.delete(socket);
      stream?.close();
    });
    socket.on("error", () => socket.destroy());
    function openStream() {
      streams
        .open(port, {
          // The page's end can go first (the viewer left, the app went to the background): a socket that has
          // closed throws when written to, and what the computer still sends has nobody to reach.
          data: (bytes) => {
            if (ended) return;
            try {
              socket.write(Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength));
            } catch {
              socket.destroy();
            }
          },
          // The computer's end closed, or the path under the stream went away.
          closed: (error) => {
            if (ended) return;
            try {
              if (error) socket.destroy();
              else socket.end();
            } catch {
              socket.destroy();
            }
          },
        }, { direct })
        .then((opened) => {
          if (ended) return opened.close();
          stream = opened;
          for (const chunk of queue) write(opened, chunk);
          queue = [];
        })
        .catch(() => socket.destroy());
    }
    if (!screen) openStream();
  });

  // A simulator shares the computer's loopback: taking the same number there
  // would put this listener where the computer looks for its own server.
  let localPort: number;
  try {
    localPort = await listen(server, Device.isDevice ? port : 0);
  } catch {
    localPort = await listen(server, 0);
  }

  return {
    port,
    localPort,
    url: `http://127.0.0.1:${localPort}/`,
    stop() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
    },
  };
}
