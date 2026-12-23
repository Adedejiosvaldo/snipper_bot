"use client";

import { useEffect, useState, useRef } from "react";
import { io, Socket } from "socket.io-client";
import {
  Crosshair,
  Loader2,
  Save,
  QrCode,
  Smartphone,
  Link2,
  LogOut,
  Terminal,
  Activity,
  Trash2,
  Zap,
  CheckCircle2,
  XCircle,
  Clock,
} from "lucide-react";
import Image from "next/image";
import GroupPicker from "./GroupPicker";
import { useRouter } from "next/navigation";

const SOCKET_SERVER_URL =
  typeof process.env.NEXT_PUBLIC_API_URL !== "undefined"
    ? process.env.NEXT_PUBLIC_API_URL
    : "http://localhost:8000";

interface Group {
  id: string;
  name: string;
}

const DAYS = [
  { n: 1, label: "Mon" },
  { n: 2, label: "Tue" },
  { n: 3, label: "Wed" },
  { n: 4, label: "Thu" },
  { n: 5, label: "Fri" },
  { n: 6, label: "Sat" },
  { n: 0, label: "Sun" },
];

const parseDays = (raw?: string) =>
  (raw ?? "1,2,3,4,5")
    .split(",")
    .filter(Boolean)
    .map(Number);

const toHHMM = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const fromHHMM = (v: string) => {
  const [h, m] = v.split(":").map(Number);
  return h * 60 + m;
};
const fmt12 = (m: number) => {
  const h = Math.floor(m / 60);
  return `${((h + 11) % 12) + 1}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

// Next window start (WAT = UTC+1, no DST) on an active day
function getNextFire(nowMs: number, days: number[], start: number, end: number) {
  if (!days.length) return null;
  const lagos = new Date(nowMs + 3600_000);
  for (let i = 0; i < 8; i++) {
    const d = new Date(
      Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate() + i, 0, start),
    );
    const endMs = d.getTime() + (end - start) * 60_000;
    if (!days.includes(d.getUTCDay()) || endMs <= lagos.getTime()) continue;
    const diff = d.getTime() - lagos.getTime();
    if (diff <= 0) return { countdown: "Window open", label: "Today" };
    const s = Math.floor(diff / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const countdown = h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h ${m}m` : `${h}h ${String(m).padStart(2, "0")}m ${String(sec).padStart(2, "0")}s`;
    const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : DAYS.find((x) => x.n === d.getUTCDay())!.label;
    return { countdown, label };
  }
  return null;
}

const FIRE_MARKS = ["🚀", "⚡", "🎯"];
function isFire(l: { level: string; message: string }) {
  return l.level === "info" && FIRE_MARKS.some((m) => l.message.includes(m));
}
// Backend prefixes "[HH:MM:SS] " — split it into its own column
function splitLog(l: { message: string }) {
  const m = l.message.match(/^\[(\d{2}:\d{2}:\d{2})\]\s*([\s\S]*)$/);
  return m ? { time: m[1], text: m[2] } : { time: "", text: l.message };
}

interface LogEntry {
  level: "info" | "warn" | "error";
  message: string;
  created_at?: number;
}

export default function Dashboard() {
  const router = useRouter();
  const [socket, setSocket] = useState<Socket | null>(null);

  // Connection State
  const [userId, setUserId] = useState("");
  const [activeUserId, setActiveUserId] = useState("");
  const [qrCode, setQrCode] = useState("");
  const [status, setStatus] = useState<
    "idle" | "loading" | "qr" | "pairing" | "connected"
  >("idle");
  const [errorMsg, setErrorMsg] = useState("");
  const [usePairingCode, setUsePairingCode] = useState(false);
  const [pairingCode, setPairingCode] = useState("");
  const [savedUsers, setSavedUsers] = useState<any[]>([]);

  // Configuration State
  const [groups, setGroups] = useState<Group[]>([]);
  const [selectedGroup, setSelectedGroup] = useState("");
  const [nameToDrop, setNameToDrop] = useState("");
  const [delayTier, setDelayTier] = useState<number | string>(0);
  const [savingStatus, setSavingStatus] = useState<
    "idle" | "saving" | "success"
  >("idle");
  const [isArmed, setIsArmed] = useState(false);
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const [activeDays, setActiveDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [windowStart, setWindowStart] = useState(958); // 3:58 PM
  const [windowEnd, setWindowEnd] = useState(965); // 4:05 PM
  const nextFire =
    now === null ? null : getNextFire(now, activeDays, windowStart, windowEnd);

  // Console State
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const logBoxRef = useRef<HTMLDivElement>(null);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [logFilter, setLogFilter] = useState<"all" | "fires" | "warn" | "error">("all");
  const [copied, setCopied] = useState(false);
  const visibleLogs = logs.filter((l) =>
    logFilter === "all" ? true : logFilter === "fires" ? isFire(l) : l.level === logFilter,
  );
  const counts = {
    warn: logs.filter((l) => l.level === "warn").length,
    error: logs.filter((l) => l.level === "error").length,
  };
  const lastFireLog = [...logs].reverse().find((l) => l.message.includes("🚀"));
  const lastFire = lastFireLog?.message.match(/(\d+)ms after unlock/)?.[1]
    ? `${lastFireLog!.message.match(/(\d+)ms after unlock/)![1]}ms`
    : lastFireLog ? splitLog(lastFireLog).time : null;
  const onLogScroll = () => {
    const el = logBoxRef.current;
    if (!el) return;
    setStickToBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  };
  const copyLogs = async () => {
    await navigator.clipboard.writeText(visibleLogs.map((l) => l.message).join("\n"));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const logsLoadedAt = useRef(0);

  const fetchLogs = async (uid: string) => {
    logsLoadedAt.current = Date.now();
    try {
      const res = await fetch(
        `${SOCKET_SERVER_URL}/api/logs/${uid}?limit=200`,
      );
      const data = await res.json();
      if (data.logs) setLogs(data.logs);
    } catch {
      /* silent */
    }
  };

  const fetchSavedUsers = async () => {
    try {
      const res = await fetch(`${SOCKET_SERVER_URL}/api/users`);
      const data = await res.json();
      if (data.users) setSavedUsers(data.users);
    } catch (err) {
      console.error("Failed to fetch saved users", err);
    }
  };

  useEffect(() => {
    fetchSavedUsers();
  }, [status]); // Refresh users when status changes (like connecting/disconnecting)

  useEffect(() => {
    const newSocket = io(SOCKET_SERVER_URL, { autoConnect: true });
    setSocket(newSocket);

    newSocket.on("connect", () => console.log("Connected to API socket"));
    newSocket.on("error", (msg) => {
      setErrorMsg(msg);
      setStatus("idle");
    });

    return () => {
      newSocket.off("connect");
      newSocket.off("error");
      newSocket.close();
    };
  }, []);

  // Auto-populate configuration if the active user is already saved
  useEffect(() => {
    if (!activeUserId) return;
    const userConfig = savedUsers.find((u) => u.id === activeUserId);
    if (userConfig && userConfig.target_group_id) {
      setNameToDrop(userConfig.name || "");
      setSelectedGroup(userConfig.target_group_id || "");
      setDelayTier(
        userConfig.delay_tier !== undefined ? userConfig.delay_tier : 0,
      );
      setActiveDays(parseDays(userConfig.active_days));
      setWindowStart(userConfig.window_start ?? 958);
      setWindowEnd(userConfig.window_end ?? 965);

      // If the node is connected, lock the UI state as Armed
      if (userConfig.session_status === "connected") {
        setIsArmed(true);
      }
    } else {
      setNameToDrop("");
      setSelectedGroup("");
      setDelayTier(0);
      setActiveDays([1, 2, 3, 4, 5]);
      setWindowStart(958);
      setWindowEnd(965);
      setIsArmed(false);
    }
  }, [activeUserId, savedUsers]);

  useEffect(() => {
    if (!socket || !activeUserId) return;

    const onQr = (qrDataUrl: string) => {
      setQrCode(qrDataUrl);
      setStatus("qr");
    };
    const onReady = () => {
      setQrCode("");
      setPairingCode("");
      setStatus("connected");
      fetchGroups(activeUserId);
      fetchLogs(activeUserId);
    };
    const onPairingCode = (code: string) => {
      setPairingCode(code);
      setStatus("pairing");
    };
    const onLog = (log: LogEntry) => {
      if (log.created_at && log.created_at < logsLoadedAt.current) return;
      setLogs((prev) => [...prev, log]);
    };

    socket.on(`qr-${activeUserId}`, onQr);
    socket.on(`ready-${activeUserId}`, onReady);
    socket.on(`pairing-code-${activeUserId}`, onPairingCode);
    socket.on(`sniper-log-${activeUserId}`, onLog);

    return () => {
      socket.off(`qr-${activeUserId}`, onQr);
      socket.off(`ready-${activeUserId}`, onReady);
      socket.off(`pairing-code-${activeUserId}`, onPairingCode);
      socket.off(`sniper-log-${activeUserId}`, onLog);
    };
  }, [socket, activeUserId]);

  useEffect(() => {
    if (stickToBottom && logBoxRef.current)
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [logs]);

  const handleLogout = async () => {
    try {
      await fetch("/api/logout", { method: "POST" });
      router.push("/login");
    } catch (e) {
      console.error("Logout failed");
    }
  };

  const startSession = async (overrideId?: string) => {
    const targetId = overrideId || userId;
    if (!targetId.trim()) {
      setErrorMsg("Please enter a valid Phone Number / User ID");
      return;
    }

    setErrorMsg("");
    setStatus("loading");
    setUserId(targetId);
    setActiveUserId(targetId);
    setLogs([]); // Clear logs while loading

    try {
      const res = await fetch(
        `${SOCKET_SERVER_URL}/api/session/status/${targetId}`,
      );
      const data = await res.json();

      if (data.connected) {
        setQrCode("");
        setPairingCode("");
        setStatus("connected");
        fetchGroups(targetId);
        fetchLogs(targetId); // Load historical logs from DB
      } else {
        socket?.emit("start-session", { userId: targetId, usePairingCode });
      }
    } catch (err) {
      socket?.emit("start-session", { userId: targetId, usePairingCode });
    }
  };

  const deleteConnection = async (idToDelete: string) => {
    if (!confirm("Are you sure you want to completely delete this session?"))
      return;
    setStatus("loading");
    try {
      await fetch(`${SOCKET_SERVER_URL}/api/session/${idToDelete}`, {
        method: "DELETE",
      });
      if (idToDelete === activeUserId) {
        setStatus("idle");
        setUserId("");
        setActiveUserId("");
        setSelectedGroup("");
        setNameToDrop("");
        setLogs([]);
      }
      fetchSavedUsers();
    } catch (err) {
      setErrorMsg("Failed to delete connection");
      setStatus("connected");
    }
  };

  const fetchGroups = async (uid: string) => {
    try {
      const res = await fetch(`${SOCKET_SERVER_URL}/api/groups/${uid}`);
      const data = await res.json();
      if (data.groups) setGroups(data.groups);
    } catch (err) {
      setErrorMsg("Failed to load WhatsApp groups.");
    }
  };

  const saveConfiguration = async () => {
    if (windowEnd <= windowStart) {
      setErrorMsg("End time must be after start time.");
      return;
    }
    if (activeDays.length === 0) {
      setErrorMsg("Select at least one active day.");
      return;
    }
    if (!selectedGroup || !nameToDrop) {
      setErrorMsg("Please select a group and provide a name to drop.");
      return;
    }
    setSavingStatus("saving");
    try {
      const res = await fetch(`${SOCKET_SERVER_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: activeUserId,
          name: nameToDrop,
          target_group_id: selectedGroup,
          delay_tier: 0,
          active_days: activeDays,
          window_start: windowStart,
          window_end: windowEnd,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setSavingStatus("success");
        setIsArmed(true);
        fetchSavedUsers();
        setTimeout(() => setSavingStatus("idle"), 3000);
      } else throw new Error(data.error);
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to save configuration.");
      setSavingStatus("idle");
    }
  };

  const testFire = async (uid: string, gid: string) => {
    if (!gid) {
      setErrorMsg("Please select a group first to test fire");
      return;
    }
    try {
      setLogs((prev) => [
        ...prev,
        { level: "info", message: `[SYS] Firing test message to group...` },
      ]);
      await fetch(`${SOCKET_SERVER_URL}/api/test-fire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: uid, groupId: gid }),
      });
    } catch (e) {
      setLogs((prev) => [
        ...prev,
        { level: "error", message: `[SYS] Test fire failed` },
      ]);
    }
  };

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-300 font-sans selection:bg-green-500/30">
      {/* Top Navigation */}
      <nav className="border-b border-white/10 bg-[#09090b]/80 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-green-500/10 flex items-center justify-center border border-green-500/20">
              <Crosshair className="w-5 h-5 text-green-500" />
            </div>
            <span className="font-semibold text-white tracking-tight">
              WhatsApp Sniper
            </span>
          </div>
          <button
            onClick={handleLogout}
            className="text-zinc-400 hover:text-white transition-colors flex items-center gap-2 text-sm font-medium"
          >
            <LogOut className="w-4 h-4" /> Log out
          </button>
        </div>
      </nav>

      <main className="max-w-7xl mx-auto px-6 py-8">
        {/* Error Bar */}
        {errorMsg && (
          <div className="mb-6 p-4 bg-red-500/10 border border-red-500/20 rounded-xl text-red-200 flex items-center gap-3 text-sm animate-in slide-in-from-top-2">
            <XCircle className="w-5 h-5 flex-shrink-0" />
            <p>{errorMsg}</p>
          </div>
        )}

        {/* Dashboard Grid */}
        <div className="grid lg:grid-cols-12 gap-6">
          {/* Left Column (Accounts & Auth) */}
          <div className="lg:col-span-4 space-y-6">
            {/* Widget 1: Connection Manager */}
            <div className="bg-[#18181b] border border-white/5 rounded-2xl p-6 shadow-xl">
              <div className="flex items-center justify-between mb-6">
                <h2 className="text-sm font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                  <Smartphone className="w-4 h-4 text-zinc-400" />{" "}
                  Authentication
                </h2>
                <div
                  className={`px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide flex items-center gap-1.5 ${status === "connected" ? "bg-green-500/10 text-green-400 border border-green-500/20" : "bg-yellow-500/10 text-yellow-500 border border-yellow-500/20"}`}
                >
                  {status === "connected" ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />{" "}
                      Active
                    </>
                  ) : (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-yellow-500" />{" "}
                      Standby
                    </>
                  )}
                </div>
              </div>

              {status === "idle" ? (
                <div className="space-y-4">
                  <div>
                    <input
                      type="text"
                      placeholder="Phone Number / ID"
                      value={userId}
                      onChange={(e) => setUserId(e.target.value)}
                      className="w-full bg-[#09090b] border border-white/10 rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-green-500/50 focus:ring-1 focus:ring-green-500/50 transition-[border-color,box-shadow] placeholder:text-zinc-600"
                    />
                  </div>

                  <div className="flex bg-[#09090b] rounded-lg p-1 border border-white/5">
                    <button
                      onClick={() => setUsePairingCode(false)}
                      className={`flex-1 text-xs font-medium py-2 rounded-md transition-[background-color,color] duration-150 ${!usePairingCode ? "bg-zinc-800 text-white shadow" : "text-zinc-500 hover:text-zinc-300"}`}
                    >
                      QR Code
                    </button>
                    <button
                      onClick={() => setUsePairingCode(true)}
                      className={`flex-1 text-xs font-medium py-2 rounded-md transition-[background-color,color] duration-150 ${usePairingCode ? "bg-zinc-800 text-white shadow" : "text-zinc-500 hover:text-zinc-300"}`}
                    >
                      Pairing Code
                    </button>
                  </div>

                  <button
                    onClick={() => startSession()}
                    className="w-full bg-white text-black hover:bg-zinc-200 font-medium py-2.5 px-4 rounded-xl transition-[background-color,scale] duration-150 ease-out active:scale-[0.96] flex justify-center items-center gap-2 text-sm"
                  >
                    {usePairingCode ? (
                      <>
                        <Link2 className="w-4 h-4" /> Get Code
                      </>
                    ) : (
                      <>
                        <QrCode className="w-4 h-4" /> Generate QR
                      </>
                    )}
                  </button>
                </div>
              ) : status === "loading" ? (
                <div className="py-12 flex flex-col items-center justify-center text-zinc-400 gap-3">
                  <Loader2 className="w-6 h-6 animate-spin text-green-500" />
                  <span className="text-sm">Connecting...</span>
                </div>
              ) : status === "qr" ? (
                <div className="flex flex-col items-center animate-in fade-in">
                  <div className="bg-white p-2 rounded-xl mb-4">
                    <Image
                      src={qrCode}
                      alt="QR"
                      width={200}
                      height={200}
                      className="rounded-lg"
                      unoptimized
                    />
                  </div>
                  <button
                    onClick={() => setStatus("idle")}
                    className="text-xs text-zinc-500 hover:text-white transition-colors"
                  >
                    Cancel
                  </button>
                </div>
              ) : status === "pairing" ? (
                <div className="flex flex-col items-center bg-[#09090b] rounded-xl p-6 border border-white/5 animate-in fade-in">
                  <span className="text-3xl font-mono tracking-[0.3em] font-bold text-green-400 mb-4">
                    {pairingCode}
                  </span>
                  <p className="text-xs text-center text-zinc-500">
                    Enter code on primary device
                  </p>
                  <button
                    onClick={() => setStatus("idle")}
                    className="text-xs text-zinc-600 hover:text-white transition-colors mt-6"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center py-6">
                  <div className="w-16 h-16 bg-green-500/10 rounded-full flex items-center justify-center mb-4">
                    <CheckCircle2 className="w-8 h-8 text-green-500" />
                  </div>
                  <p className="font-medium text-white mb-1">
                    WhatsApp connected
                  </p>
                  <p className="text-xs text-zinc-500 font-mono">
                    {activeUserId}
                  </p>
                </div>
              )}
            </div>

            {/* Widget 2: Active Snipers (Master Control) */}
            <div className="bg-[#18181b] border border-white/5 rounded-2xl p-6 shadow-xl flex flex-col min-h-[300px]">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-sm font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                  <Activity className="w-4 h-4 text-zinc-400" /> Accounts
                </h2>
                <span className="bg-[#09090b] border border-white/10 text-xs px-2 py-0.5 rounded text-zinc-400">
                  {savedUsers.length}
                </span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2 pr-2 custom-scrollbar -mx-2 px-2">
                {savedUsers.length === 0 ? (
                  <p className="text-xs text-zinc-500 text-center py-8">
                    No accounts yet
                  </p>
                ) : (
                  savedUsers.map((u) => (
                    <div
                      key={u.id}
                      className={`group relative bg-[#09090b] border rounded-xl p-3 transition-[border-color,box-shadow] duration-150 ${activeUserId === u.id ? "border-green-500/30 shadow-[0_0_15px_rgba(34,197,94,0.1)]" : "border-white/5 hover:border-white/20"}`}
                    >
                      <div
                        className="flex justify-between items-start mb-2 cursor-pointer"
                        onClick={() => startSession(u.id)}
                      >
                        <div>
                          <p
                            className={`text-sm font-medium ${activeUserId === u.id ? "text-green-400" : "text-white"}`}
                          >
                            {u.name || "Unnamed"}
                          </p>
                          <p className="text-[10px] text-zinc-500 font-mono mt-0.5">
                            {u.id}
                          </p>
                          <p
                            className={`text-[10px] font-medium mt-0.5 ${u.session_status === "connected" ? "text-green-400" : "text-red-400"}`}
                          >
                            {u.session_status === "connected"
                              ? "Active"
                              : "Session lost"}
                          </p>
                        </div>
                        <div
                          className={`w-2 h-2 rounded-full ${u.session_status === "connected" ? "bg-green-500" : "bg-red-500"}`}
                          title={u.session_status}
                        />
                      </div>

                      {activeUserId === u.id &&
                        u.session_status === "connected" && (
                          <div className="flex items-center gap-2 mt-3 pt-3 border-t border-white/5">
                            <button
                              onClick={() => testFire(u.id, u.target_group_id)}
                              className="flex-1 bg-white/5 hover:bg-white/10 text-xs text-zinc-300 py-1.5 rounded transition-colors flex items-center justify-center gap-1.5"
                            >
                              <Zap className="w-3 h-3 text-yellow-400" /> Test send
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                deleteConnection(u.id);
                              }}
                              className="w-8 h-7 bg-red-500/10 hover:bg-red-500/20 text-red-400 rounded flex items-center justify-center transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Right Column (Config & Console) */}
          <div className="lg:col-span-8 flex flex-col gap-6">
            {/* Widget 3: Configuration */}
            <div
              className={`bg-[#18181b] border border-white/5 rounded-2xl p-6 shadow-xl transition-opacity duration-300 ${status !== "connected" ? "opacity-50 pointer-events-none" : ""}`}
            >
              <h2 className="text-sm font-semibold text-white uppercase tracking-wider flex items-center gap-2 mb-6">
                <Crosshair className="w-4 h-4 text-zinc-400" /> Sniper Setup
              </h2>

              <div className="grid md:grid-cols-2 gap-6">
                <div className="space-y-4">
                  <div>
                    <label className="block text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-2">
                      Message to send
                    </label>
                    <input
                      type="text"
                      placeholder="Joseph Adewunmi"
                      value={nameToDrop}
                      onChange={(e) => setNameToDrop(e.target.value)}
                      disabled={isArmed}
                      className="w-full bg-[#09090b] border border-white/5 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-green-500/50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-2">
                      Group
                    </label>
                    <GroupPicker
                      groups={groups}
                      value={selectedGroup}
                      onChange={setSelectedGroup}
                      disabled={isArmed}
                    />
                  </div>
                  <fieldset disabled={isArmed}>
                    <legend className="block text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-2">
                      Active Days
                    </legend>
                    <div className="grid grid-cols-7 gap-1.5">
                      {DAYS.map(({ n, label }) => {
                        const on = activeDays.includes(n);
                        return (
                          <button
                            key={n}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              setActiveDays((prev) =>
                                on ? prev.filter((d) => d !== n) : [...prev, n],
                              )
                            }
                            className={`py-2 rounded-lg text-xs font-medium border transition-[background-color,color,border-color,scale] duration-150 ease-out enabled:active:scale-[0.96] disabled:opacity-50 disabled:cursor-not-allowed ${on ? "bg-green-500/15 text-green-400 border-green-500/30" : "bg-[#09090b] text-zinc-500 border-white/5 hover:text-zinc-300"}`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>
                  <fieldset disabled={isArmed}>
                    <legend className="block text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-2">
                      Fire Window (WAT)
                    </legend>
                    <div className="grid grid-cols-2 gap-3">
                      {[
                        { label: "From", v: windowStart, set: setWindowStart },
                        { label: "Until", v: windowEnd, set: setWindowEnd },
                      ].map(({ label, v, set }) => (
                        <label key={label} className="block">
                          <span className="block text-[10px] text-zinc-600 mb-1">{label}</span>
                          <input
                            type="time"
                            value={toHHMM(v)}
                            onChange={(e) => e.target.value && set(fromHHMM(e.target.value))}
                            className="w-full bg-[#09090b] border border-white/5 rounded-xl px-3 py-2 text-sm text-zinc-200 tabular-nums [color-scheme:dark] focus:outline-none focus:border-green-500/50 transition-[border-color] duration-150 disabled:opacity-50 disabled:cursor-not-allowed"
                          />
                        </label>
                      ))}
                    </div>
                    <p className={`text-[10px] mt-2 ${windowEnd <= windowStart ? "text-red-400" : "text-zinc-600"}`}>
                      {windowEnd <= windowStart
                        ? "End time must be after start time."
                        : `Fires when the group unlocks between ${fmt12(windowStart)} and ${fmt12(windowEnd)}.`}
                    </p>
                  </fieldset>
                </div>

                <div className="space-y-4 flex flex-col">
                  <div className="flex-1 rounded-xl bg-[#09090b] border border-white/5 p-5 flex flex-col justify-center">
                    <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-2 flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5" /> Next fire window
                    </p>
                    {nextFire ? (
                      <>
                        <p className="text-2xl font-semibold text-white tabular-nums">
                          {nextFire.countdown}
                        </p>
                        <p className="text-xs text-zinc-500 mt-1">
                          {nextFire.label} · {fmt12(windowStart)} WAT
                        </p>
                      </>
                    ) : (
                      <p className="text-sm text-zinc-500">
                        {now === null ? "—" : "No active days selected"}
                      </p>
                    )}
                    <p
                      className={`mt-4 text-xs font-medium flex items-center gap-1.5 ${isArmed ? "text-green-400" : "text-zinc-500"}`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${isArmed ? "bg-green-500" : "bg-zinc-600"}`}
                      />
                      {isArmed ? "Armed — sends instantly on unlock" : "Not armed — save to arm"}
                    </p>
                  </div>

                  {isArmed ? (
                    <button
                      onClick={() => setIsArmed(false)}
                      className="w-full py-2.5 px-4 rounded-xl text-sm font-medium transition-[background-color,color,scale] duration-150 ease-out enabled:active:scale-[0.96] flex items-center justify-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-white border border-white/10"
                    >
                      Edit
                    </button>
                  ) : (
                    <button
                      onClick={saveConfiguration}
                      disabled={savingStatus !== "idle"}
                      className={`w-full py-2.5 px-4 rounded-xl text-sm font-medium transition-[background-color,color,scale] duration-150 ease-out enabled:active:scale-[0.96] flex items-center justify-center gap-2
                          ${savingStatus === "success" ? "bg-green-500/20 text-green-400 border border-green-500/20" : "bg-white text-black hover:bg-zinc-200"}`}
                    >
                      {savingStatus === "idle" && (
                        <>
                          <Save className="w-4 h-4" /> Save & Arm
                        </>
                      )}
                      {savingStatus === "saving" && (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />{" "}
                          Saving...
                        </>
                      )}
                      {savingStatus === "success" && "Armed"}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Widget 4: Activity Log */}
            <div className="bg-[#18181b] border border-white/5 rounded-2xl overflow-hidden shadow-xl flex-1 flex flex-col min-h-[360px]">
              <div className="bg-[#09090b] px-4 py-2.5 border-b border-white/5 flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2">
                  <Terminal className="w-4 h-4 text-zinc-500" />
                  <span className="text-xs font-medium text-zinc-300">Activity</span>
                  {lastFire && (
                    <span className="text-[10px] font-mono text-green-400 bg-green-500/10 border border-green-500/20 rounded px-1.5 py-0.5">
                      last fire {lastFire}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  {(["all", "fires", "warn", "error"] as const).map((f) => (
                    <button
                      key={f}
                      onClick={() => setLogFilter(f)}
                      aria-pressed={logFilter === f}
                      className={`text-[11px] px-2 py-1 rounded-md transition-[background-color,color] duration-150 ${logFilter === f ? "bg-zinc-800 text-white" : "text-zinc-500 hover:text-zinc-300"}`}
                    >
                      {f === "all" ? "All" : f === "fires" ? "Fires" : f === "warn" ? `Warnings${counts.warn ? ` ${counts.warn}` : ""}` : `Errors${counts.error ? ` ${counts.error}` : ""}`}
                    </button>
                  ))}
                  <span className="w-px h-4 bg-white/10 mx-1" />
                  <button
                    onClick={copyLogs}
                    disabled={!logs.length}
                    className="text-[11px] px-2 py-1 rounded-md text-zinc-500 hover:text-zinc-300 disabled:opacity-40 transition-colors duration-150"
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <button
                    onClick={() => setLogs([])}
                    disabled={!logs.length}
                    className="text-zinc-600 hover:text-zinc-400 disabled:opacity-40 p-1 transition-colors duration-150"
                    title="Clear view (logs stay saved)"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="relative flex-1 min-h-0">
                <div
                  ref={logBoxRef}
                  onScroll={onLogScroll}
                  className="absolute inset-0 bg-[#09090b]/50 py-2 font-mono text-[11.5px] leading-relaxed overflow-y-auto overscroll-contain custom-scrollbar"
                >
                  {visibleLogs.length === 0 ? (
                    <p className="text-zinc-600 text-center py-10">
                      {logs.length ? "Nothing matches this filter" : "No activity yet"}
                    </p>
                  ) : (
                    visibleLogs.map((log, i) => {
                      const { time, text } = splitLog(log);
                      const fire = isFire(log);
                      return (
                        <div
                          key={i}
                          className={`grid grid-cols-[64px_44px_1fr] gap-2 px-4 py-0.5 hover:bg-white/[0.03] ${fire ? "bg-green-500/[0.06]" : ""} ${log.level === "error" ? "bg-red-500/[0.05]" : ""}`}
                        >
                          <span className="text-zinc-600 tabular-nums">{time}</span>
                          <span
                            className={`text-[10px] font-semibold uppercase self-center ${log.level === "error" ? "text-red-400" : log.level === "warn" ? "text-yellow-500" : fire ? "text-green-400" : "text-zinc-600"}`}
                          >
                            {log.level === "error" ? "ERR" : log.level === "warn" ? "WARN" : fire ? "FIRE" : "INFO"}
                          </span>
                          <span
                            className={`break-words ${log.level === "error" ? "text-red-300" : log.level === "warn" ? "text-yellow-200/90" : fire ? "text-green-300 font-semibold" : "text-zinc-300"}`}
                          >
                            {text}
                          </span>
                        </div>
                      );
                    })
                  )}
                </div>
                {!stickToBottom && visibleLogs.length > 0 && (
                  <button
                    onClick={() => {
                      setStickToBottom(true);
                      logBoxRef.current?.scrollTo({ top: logBoxRef.current.scrollHeight });
                    }}
                    className="absolute bottom-3 right-4 text-[11px] bg-zinc-800 hover:bg-zinc-700 text-white px-3 py-1.5 rounded-full shadow-lg transition-[background-color,scale] duration-150 ease-out active:scale-[0.96]"
                  >
                    ↓ Jump to latest
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
