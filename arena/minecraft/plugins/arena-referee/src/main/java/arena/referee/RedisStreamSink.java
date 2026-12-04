package arena.referee;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.logging.Logger;

/**
 * Publishes committed JSONL events to a Redis Stream ({@code arena:events:<match_id>}) over RESP2.
 * Runs on its own daemon thread so a Redis outage never blocks disk writes or the server tick.
 */
final class RedisStreamSink implements AutoCloseable {

    private record Item(long seq, String payload) {}

    private static final int QUEUE_CAPACITY = 50_000;

    private final String host;
    private final int port;
    private final String password;
    private final String streamKey;
    private final Logger log;
    private final ArrayBlockingQueue<Item> queue = new ArrayBlockingQueue<>(QUEUE_CAPACITY);
    private final Thread worker;
    private volatile boolean stopping;

    RedisStreamSink(String host, int port, String password, String streamKey, Logger log) {
        this.host = host;
        this.port = port;
        this.password = password == null ? "" : password;
        this.streamKey = streamKey;
        this.log = log;
        this.worker = new Thread(this::run, "arena-redis-sink");
        this.worker.setDaemon(true);
        this.worker.start();
    }

    void publish(long seq, String jsonLine) {
        if (stopping) {
            return;
        }
        if (!queue.offer(new Item(seq, jsonLine))) {
            queue.poll(); // drop oldest in memory only; local JSONL remains source of truth
            queue.offer(new Item(seq, jsonLine));
            log.warning("Redis sink queue full; dropped oldest buffered event (JSONL intact)");
        }
    }

    @Override
    public void close() {
        stopping = true;
        worker.interrupt();
        try {
            worker.join(3000);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void run() {
        Socket socket = null;
        OutputStream out = null;
        BufferedInputStream in = null;
        Item pending = null;
        long backoffMs = 500;

        while (!stopping || pending != null || !queue.isEmpty()) {
            try {
                if (pending == null) {
                    pending = stopping ? queue.poll() : queue.poll(250, TimeUnit.MILLISECONDS);
                    if (pending == null) {
                        continue;
                    }
                }
                if (socket == null || socket.isClosed()) {
                    socket = new Socket();
                    socket.connect(new InetSocketAddress(host, port), 3000);
                    socket.setSoTimeout(5000);
                    out = new BufferedOutputStream(socket.getOutputStream());
                    in = new BufferedInputStream(socket.getInputStream());
                    if (!password.isEmpty()) {
                        send(out, in, "AUTH", password);
                    }
                    backoffMs = 500;
                }
                send(out, in, "XADD", streamKey, "*", "seq", Long.toString(pending.seq()), "payload", pending.payload());
                pending = null;
            } catch (InterruptedException e) {
                if (!stopping) {
                    Thread.currentThread().interrupt();
                }
            } catch (IOException e) {
                closeQuietly(socket);
                socket = null;
                if (stopping) {
                    break;
                }
                log.warning("Redis sink error (" + e.getMessage() + "), retrying in " + backoffMs + " ms");
                try {
                    Thread.sleep(backoffMs);
                } catch (InterruptedException ie) {
                    if (stopping) {
                        break;
                    }
                }
                backoffMs = Math.min(10_000, backoffMs * 2);
            }
        }
        closeQuietly(socket);
    }

    private static void send(OutputStream out, InputStream in, String... args) throws IOException {
        StringBuilder head = new StringBuilder().append('*').append(args.length).append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));
        for (String arg : args) {
            byte[] b = arg.getBytes(StandardCharsets.UTF_8);
            out.write(('$' + Integer.toString(b.length) + "\r\n").getBytes(StandardCharsets.UTF_8));
            out.write(b);
            out.write("\r\n".getBytes(StandardCharsets.UTF_8));
        }
        out.flush();
        String reply = readLine(in);
        if (reply == null) {
            throw new IOException("Redis closed connection");
        }
        if (reply.startsWith("-")) {
            throw new IOException("Redis error: " + reply);
        }
        if (reply.startsWith("$")) {
            int len = Integer.parseInt(reply.substring(1));
            if (len >= 0) {
                byte[] skip = in.readNBytes(len + 2);
                if (skip.length < len + 2) {
                    throw new IOException("Truncated Redis bulk reply");
                }
            }
        }
    }

    private static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int prev = -1;
        int cur;
        while ((cur = in.read()) != -1) {
            if (prev == '\r' && cur == '\n') {
                sb.setLength(sb.length() - 1);
                return sb.toString();
            }
            sb.append((char) cur);
            prev = cur;
        }
        return null;
    }

    private static void closeQuietly(Socket s) {
        if (s != null) {
            try {
                s.close();
            } catch (IOException ignored) { }
        }
    }
}