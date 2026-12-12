package com.weread.reader;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Private bridge for the WeRead confirmation endpoint, using Android's TLS/network stack. */
final class NativeLogin {
    private static final String ENDPOINT = "https://weread.qq.com/web/login/getinfo";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
    static int start(String token) throws IOException {
        ServerSocket listener = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        ThreadPoolExecutor workers = new ThreadPoolExecutor(2, 2, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(4), r -> {
            Thread t = new Thread(r, "weread-login-request"); t.setDaemon(true); return t;
        });
        Thread accept = new Thread(() -> {
            try {
                while (!listener.isClosed()) {
                    Socket socket = listener.accept();
                    try { workers.execute(() -> handle(socket, token)); }
                    catch (RejectedExecutionException e) { try { socket.close(); } catch(IOException ignored) {} }
                }
            } catch(IOException ignored) { workers.shutdownNow(); }
        }, "weread-native-login");
        accept.setDaemon(true); accept.start();
        return listener.getLocalPort();
    }
    private static String readLine(InputStream input, int limit) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        for (int i=0;i<limit;i++) {
            int b=input.read(); if(b<0)throw new EOFException();
            if(b==10)return bytes.toString("UTF-8");
            bytes.write(b);
        }
        throw new IOException("request too large");
    }
    private static void handle(Socket socket, String token) {
        try (Socket s=socket) {
            s.setSoTimeout(5000);
            JSONObject request=new JSONObject(readLine(s.getInputStream(),8192));
            if(!MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8),request.optString("token").getBytes(StandardCharsets.UTF_8)))return;
            String uid=request.optString("uid"),otp=request.optString("otp");
            if(uid.isEmpty()||uid.length()>256||otp.length()>64)return;
            JSONObject result;
            try { result=poll(uid,otp); }
            catch(Exception e) {
                String code=e instanceof SocketTimeoutException ? "ETIMEDOUT" :
                    e instanceof UnknownHostException ? "ENOTFOUND" :
                    e instanceof javax.net.ssl.SSLException ? "CERT_NATIVE_TLS" :
                    e instanceof ConnectException ? "ECONNREFUSED" : "ECONNABORTED";
                result=new JSONObject().put("error",code);
            }
            OutputStream output=s.getOutputStream();
            output.write((result.toString()+"\n").getBytes(StandardCharsets.UTF_8));
            output.flush();
        } catch(Exception ignored) { /* No secrets or raw response bodies in logs. */ }
    }
    private static JSONObject poll(String uid,String otp) throws Exception {
        HttpsURLConnection connection=(HttpsURLConnection)new URL(ENDPOINT).openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(45000);
            connection.setUseCaches(false);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type","application/json");
            connection.setRequestProperty("Accept","application/json, text/plain, */*");
            connection.setRequestProperty("User-Agent",UA);
            connection.setRequestProperty("Origin","https://weread.qq.com");
            connection.setRequestProperty("Referer","https://weread.qq.com/");
            connection.setRequestProperty("Connection","close");
            JSONObject body=new JSONObject().put("uid",uid);
            if(!otp.isEmpty())body.put("otp",otp);
            byte[] payload=body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            try(OutputStream output=connection.getOutputStream()){output.write(payload);}
            int status=connection.getResponseCode();
            JSONObject result=new JSONObject().put("status",status);
            InputStream stream=status>=400?connection.getErrorStream():connection.getInputStream();
            if(stream!=null){
                try(InputStream in=stream; ByteArrayOutputStream out=new ByteArrayOutputStream()){
                    byte[] buf=new byte[4096];int n;
                    while((n=in.read(buf))!=-1){if(out.size()+n>524288)throw new IOException("response too large");out.write(buf,0,n);}
                    try{result.put("data",new JSONObject(out.toString("UTF-8")));}catch(org.json.JSONException ignored){}
                }
            }
            return result;
        } finally {connection.disconnect();}
    }
}
