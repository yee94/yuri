package com.yee94.yuri.nsh;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * In-memory snapshot of the selected Host for Android's background notification stream.
 * Credentials never leave process memory and are never written to Intent extras or disk.
 */
public final class NotificationStreamConfig {
    public static final class Destination {
        public final String kind;
        public final String id;
        public final String projectID;

        public Destination(String kind, String id, String projectID) {
            this.kind = kind;
            this.id = id;
            this.projectID = projectID;
        }
    }

    public final String connectionID;
    public final String authorizationID;
    public final String baseUrl;
    public final String token;
    public final ConnectionEditorRelay relay;
    public final String language;
    public final boolean preferRelay;

    public NotificationStreamConfig(String connectionID, String authorizationID, String baseUrl, String token,
                                    ConnectionEditorRelay relay, String language, boolean preferRelay) {
        this.connectionID = connectionID;
        this.authorizationID = authorizationID;
        this.baseUrl = baseUrl == null ? "" : baseUrl;
        this.token = token == null ? "" : token;
        this.relay = relay;
        this.language = NotificationPolicy.LANGUAGES.contains(language) ? language : "en";
        this.preferRelay = preferRelay;
    }

    public boolean sameScope(String hostID, String authID) {
        return Objects.equals(connectionID, hostID) && Objects.equals(authorizationID, authID);
    }

    public boolean sameConfig(NotificationStreamConfig other) {
        if (other == null) return false;
        return Objects.equals(connectionID, other.connectionID)
                && Objects.equals(authorizationID, other.authorizationID)
                && Objects.equals(baseUrl, other.baseUrl)
                && Objects.equals(token, other.token)
                && Objects.equals(relay == null ? null : relay.scope(), other.relay == null ? null : other.relay.scope())
                && Objects.equals(language, other.language)
                && preferRelay == other.preferRelay;
    }

    /** Parse an incoming `/api/notifications/native-stream` event into a safe route destination. */
    public static Destination destinationFromEvent(Map<String, Object> event) {
        if (event == null) return null;
        String taskID = stringField(event, "taskID");
        String projectID = stringField(event, "projectID");
        if (taskID != null && projectID != null
                && NotificationPolicy.identifier(taskID) && NotificationPolicy.identifier(projectID)) {
            return new Destination("schedule", taskID, projectID);
        }
        String assistantID = stringField(event, "assistantID");
        if (assistantID != null && NotificationPolicy.identifier(assistantID)) {
            return new Destination("assistant", assistantID, null);
        }
        String sessionId = stringField(event, "sessionId");
        if (sessionId == null) sessionId = stringField(event, "sessionID");
        if (sessionId != null && NotificationPolicy.identifier(sessionId) && !"live".equals(sessionId)) {
            return new Destination("session", sessionId, null);
        }
        return null;
    }

    private static String stringField(Map<String, Object> map, String key) {
        Object raw = map.get(key);
        if (!(raw instanceof String)) return null;
        String trimmed = ((String) raw).trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    /** Localized status and alert copy for Android's background notification service. */
    public static Map<String, String> labels(String language) {
        Map<String, String> out = new LinkedHashMap<>();
        if ("zh-CN".equals(language)) {
            out.put("service", "Yuri 通知服务");
            out.put("connected", "已连接到 Yuri");
            out.put("connecting", "正在连接 Yuri…");
            out.put("reconnecting", "正在重新连接 Yuri…");
            out.put("auth", "需要重新授权 Yuri");
            out.put("gap", "离线期间有新动态，打开 Yuri 查看。");
            out.put("error", "出现错误");
        } else if ("zh-TW".equals(language)) {
            out.put("service", "Yuri 通知服務");
            out.put("connected", "已連線至 Yuri");
            out.put("connecting", "正在連線至 Yuri…");
            out.put("reconnecting", "正在重新連線至 Yuri…");
            out.put("auth", "需要重新授權 Yuri");
            out.put("gap", "離線期間有新動態，開啟 Yuri 查看。");
            out.put("error", "發生錯誤");
        } else if ("ja".equals(language)) {
            out.put("service", "Yuri 通知サービス");
            out.put("connected", "Yuri に接続済み");
            out.put("connecting", "Yuri に接続中…");
            out.put("reconnecting", "Yuri に再接続中…");
            out.put("auth", "Yuri の再認証が必要です");
            out.put("gap", "オフライン中に更新がありました。Yuri を開いて確認してください。");
            out.put("error", "エラーが発生しました");
        } else if ("ko".equals(language)) {
            out.put("service", "Yuri 알림 서비스");
            out.put("connected", "Yuri에 연결됨");
            out.put("connecting", "Yuri에 연결 중…");
            out.put("reconnecting", "Yuri에 다시 연결 중…");
            out.put("auth", "Yuri 재인증이 필요합니다");
            out.put("gap", "오프라인 동안 새 업데이트가 있습니다. Yuri를 열어 확인하세요.");
            out.put("error", "오류가 발생했습니다");
        } else if ("fr".equals(language)) {
            out.put("service", "Notifications Yuri");
            out.put("connected", "Connecté à Yuri");
            out.put("connecting", "Connexion à Yuri…");
            out.put("reconnecting", "Reconnexion à Yuri…");
            out.put("auth", "Réautorisation Yuri requise");
            out.put("gap", "Nouvelles mises à jour hors ligne. Ouvrez Yuri pour consulter.");
            out.put("error", "Une erreur est survenue");
        } else if ("es".equals(language)) {
            out.put("service", "Notificaciones de Yuri");
            out.put("connected", "Conectado a Yuri");
            out.put("connecting", "Conectando con Yuri…");
            out.put("reconnecting", "Reconectando con Yuri…");
            out.put("auth", "Se requiere volver a autorizar Yuri");
            out.put("gap", "Hubo novedades sin conexión. Abre Yuri para verlas.");
            out.put("error", "Algo salió mal");
        } else if ("pl".equals(language)) {
            out.put("service", "Powiadomienia Yuri");
            out.put("connected", "Połączono z Yuri");
            out.put("connecting", "Łączenie z Yuri…");
            out.put("reconnecting", "Ponowne łączenie z Yuri…");
            out.put("auth", "Wymagana ponowna autoryzacja Yuri");
            out.put("gap", "Nowe aktualizacje w trybie offline. Otwórz Yuri.");
            out.put("error", "Wystąpił błąd");
        } else if ("pt-BR".equals(language)) {
            out.put("service", "Notificações do Yuri");
            out.put("connected", "Conectado ao Yuri");
            out.put("connecting", "Conectando ao Yuri…");
            out.put("reconnecting", "Reconectando ao Yuri…");
            out.put("auth", "Reautorização do Yuri necessária");
            out.put("gap", "Novidades enquanto offline. Abra o Yuri para ver.");
            out.put("error", "Algo deu errado");
        } else if ("uk".equals(language)) {
            out.put("service", "Сповіщення Yuri");
            out.put("connected", "Підключено до Yuri");
            out.put("connecting", "Підключення до Yuri…");
            out.put("reconnecting", "Повторне підключення до Yuri…");
            out.put("auth", "Потрібна повторна авторизація Yuri");
            out.put("gap", "Є нові події офлайн. Відкрийте Yuri для перегляду.");
            out.put("error", "Сталася помилка");
        } else {
            out.put("service", "Yuri Notifications");
            out.put("connected", "Connected to Yuri");
            out.put("connecting", "Connecting to Yuri…");
            out.put("reconnecting", "Reconnecting to Yuri…");
            out.put("auth", "Yuri authorization required");
            out.put("gap", "New updates arrived while offline. Open Yuri to view.");
            out.put("error", "Something went wrong");
        }
        return out;
    }

    @Override
    public String toString() {
        return "NotificationStreamConfig{connectionID=" + connectionID + ", relay=" + (relay != null) + "}";
    }
}
