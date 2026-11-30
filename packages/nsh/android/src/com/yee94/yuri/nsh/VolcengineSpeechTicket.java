package com.yee94.yuri.nsh;

import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;

final class VolcengineSpeechTicket {
    interface Source {
        HostLease.RawResponse requestSpeechTicket(String kind) throws Exception;
    }

    static final int FRAME_LIMIT = 1024 * 1024;
    static final int TICKET_LIMIT = 65536;
    final String resource;
    final String url;

    static Map<String, Object> request(HostLease lease, String kind) throws VoiceRecognitionFailure {
        if (!(lease instanceof Source)) throw failed();
        try {
            HostLease.RawResponse response = ((Source) lease).requestSpeechTicket(kind);
            if (!lease.isCurrent()) throw VoiceRecognitionFailure.of("cancelled");
            if (response.status == 404) return null;
            if (response.status < 200 || response.status >= 300 || response.data.length > TICKET_LIMIT) throw failed();
            String mime = response.mime.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
            if (mime.equals("text/html")) return null;
            if (!mime.equals("application/json")) throw failed();
            Map<String, Object> ticket = json(response.data);
            return "host".equals(ticket.get("transport")) ? null : ticket;
        } catch (VoiceRecognitionFailure error) {
            throw error;
        } catch (Exception error) {
            throw lease.isCurrent() ? failed() : VoiceRecognitionFailure.of("cancelled");
        }
    }

    VolcengineSpeechTicket(Map<String, Object> ticket, String path) throws VoiceRecognitionFailure {
        String token = field(ticket, "token", "[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+", 16384);
        String app = field(ticket, "appId", "[A-Za-z0-9_-]{1,128}", 128);
        resource = field(ticket, "resourceId", "[A-Za-z0-9._-]{1,128}", 128);
        long now = System.currentTimeMillis();
        double expiration = number(ticket.get("expiresAt"), now + 5000, now + 360000);
        if (!"volcengine-direct".equals(ticket.get("transport")) || expiration <= now + 5000) throw failed();
        url = "wss://openspeech.bytedance.com" + path + "?api_app_key=" + app
                + "&api_access_key=Jwt%3B%20" + token + "&api_resource_id=" + resource;
    }

    static String field(Map<String, Object> ticket, String name, String pattern, int length) throws VoiceRecognitionFailure {
        Object value = ticket.get(name);
        if (!(value instanceof String) || ((String) value).length() > length || !((String) value).matches(pattern)) throw failed();
        return (String) value;
    }

    static double number(Object value, double minimum, double maximum) throws VoiceRecognitionFailure {
        if (!(value instanceof Number)) throw failed();
        double number = ((Number) value).doubleValue();
        if (!Double.isFinite(number) || number < minimum || number > maximum) throw failed();
        return number;
    }

    static VoiceRecognitionFailure failed() {
        return VoiceRecognitionFailure.of("transport");
    }

    static Map<String, Object> json(byte[] data) throws VoiceRecognitionFailure {
        try {
            Map<String, Object> parsed = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(data, StandardCharsets.UTF_8), 64));
            if (parsed != null) return parsed;
        } catch (RuntimeBridgeFailure error) {
            throw failed();
        }
        throw failed();
    }
}
