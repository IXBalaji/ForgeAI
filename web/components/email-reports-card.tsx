"use client";

import { useEffect, useState } from "react";
import { TagInput } from "./tag-input";
import { describeTestAlert, toTestAlertChannels } from "@/lib/diagnostics-shared";
import { joinEmails, parseEmails } from "@/lib/emails";

interface EmailSettings {
  emailTo: string;
  emailCc: string;
  emailBcc: string;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  emailFrom: string;
  smtpConfigured: boolean;
}

type Message = { type: "success" | "error"; text: string };

/** Recipients for cycle reports. The tag inputs replace the old comma-separated fields and "Current recipients" card. */
export function EmailReportsCard() {
  const [settings, setSettings] = useState<EmailSettings | null>(null);
  const [to, setTo] = useState<string[]>([]);
  const [cc, setCc] = useState<string[]>([]);
  const [bcc, setBcc] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [alerting, setAlerting] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);

  useEffect(() => {
    fetch("/api/settings/email")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: EmailSettings) => {
        setSettings(data);
        setTo(parseEmails(data.emailTo));
        setCc(parseEmails(data.emailCc));
        setBcc(parseEmails(data.emailBcc));
      })
      .catch(() => setMessage({ type: "error", text: "Failed to load email settings." }))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/settings/email", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emailTo: joinEmails(to), emailCc: joinEmails(cc), emailBcc: joinEmails(bcc) }),
      });
      if (!res.ok) throw new Error("Save failed");
      setMessage({ type: "success", text: "Email settings saved." });
    } catch {
      setMessage({ type: "error", text: "Failed to save email settings." });
    } finally {
      setSaving(false);
    }
  };

  const handleTestAlert = async () => {
    setAlerting(true);
    setMessage(null);
    try {
      const res = await fetch("/api/diagnostics/test-alert", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (res.status === 429) {
        const secs = Number(data?.retryAfterSeconds);
        setMessage({
          type: "error",
          text: Number.isFinite(secs)
            ? `Please wait ${secs} second${secs === 1 ? "" : "s"} before sending another test alert.`
            : "Please wait before sending another test alert.",
        });
      } else if (!res.ok) {
        setMessage({ type: "error", text: "Test alert failed." });
      } else {
        const channels = toTestAlertChannels(data?.channels);
        const text = channels ? describeTestAlert(channels) : data?.sent ? "Test alert sent." : "Test alert not delivered.";
        setMessage({ type: data?.sent ? "success" : "error", text });
      }
    } catch {
      setMessage({ type: "error", text: "Test alert failed." });
    } finally {
      setAlerting(false);
    }
  };

  return (
    <section id="mail" className="card settings-card" aria-labelledby="mail-heading">
      <div>
        <h2 id="mail-heading" className="card__title">Email reports</h2>
        <p className="muted-text">
          {loading ? (
            "Loading…"
          ) : settings?.smtpConfigured ? (
            <>
              Cycle summaries and error alerts are sent from <span className="mono">{settings.emailFrom || settings.smtpUser}</span> via{" "}
              <span className="mono">
                {settings.smtpHost}:{settings.smtpPort}
              </span>
              .
            </>
          ) : (
            <>
              SMTP is not configured. Set <span className="mono">SMTP_HOST</span>, <span className="mono">SMTP_USER</span> and <span className="mono">SMTP_PASS</span> in your{" "}
              <span className="mono">.env</span> file to enable email delivery.
            </>
          )}
        </p>
      </div>

      {!loading ? (
        <>
          <TagInput label="To" emails={to} onChange={setTo} placeholder="alice@example.com" />
          <div className="field-grid">
            <TagInput label="CC" hint="visible copy" emails={cc} onChange={setCc} placeholder="manager@example.com" />
            <TagInput label="BCC" hint="hidden copy" emails={bcc} onChange={setBcc} placeholder="audit@example.com" />
          </div>
        </>
      ) : null}

      {message ? (
        <div role="status" className={`notice ${message.type === "success" ? "notice--success" : "notice--danger"}`}>
          {message.text}
        </div>
      ) : null}

      <div className="settings-card__footer">
        <button type="button" className="btn btn--secondary" onClick={handleTestAlert} disabled={alerting}>
          {alerting ? "Sending…" : "Send test alert"}
        </button>
        <button type="button" className="btn btn--primary" onClick={handleSave} disabled={saving || loading || to.length === 0}>
          {saving ? "Saving…" : "Save changes"}
        </button>
      </div>
    </section>
  );
}
