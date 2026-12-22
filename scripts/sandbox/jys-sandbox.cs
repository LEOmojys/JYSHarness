// Windows process sandbox. Compiled with the in-box .NET Framework compiler.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

[StructLayout(LayoutKind.Sequential)]
struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
}

[StructLayout(LayoutKind.Sequential)]
struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
}

[StructLayout(LayoutKind.Sequential)]
struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
}

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput, hStdOutput, hStdError;
}

[StructLayout(LayoutKind.Sequential)]
struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
}

[StructLayout(LayoutKind.Sequential)]
struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int dwProcessId, dwThreadId;
}

static class Native {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);

    [DllImport("kernel32.dll")]
    public static extern void DeleteProcThreadAttributeList(IntPtr list);


    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint len);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessAsUser(IntPtr token, string app, StringBuilder cmdLine, IntPtr pa, IntPtr ta,
        bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint timeout);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [StructLayout(LayoutKind.Sequential)]
    public struct SidAttr { public IntPtr sid; public uint attributes; }

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabled, IntPtr disable,
        uint deleted, IntPtr delete, uint count, SidAttr[] restrict, out IntPtr restricted);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetStdHandle(int n);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool ConvertStringSidToSid(string str, out IntPtr sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, uint len);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll")]
    public static extern IntPtr LocalFree(IntPtr h);
}

// Restricting SIDs participate in a second access check. They do not grant a
// user rights that their ordinary access token lacks. Never lower a file label.
// The reserved prefix + four random components cannot be a local account SID.
sealed class WorkspaceLease : IDisposable {
    const string Prefix = "S-1-5-21-1247368019-270625071-";
    const string Live = @"Global\JYSHarness-lease-";
    readonly string root;
    readonly EventWaitHandle alive;
    public readonly SecurityIdentifier Id;
    readonly bool writable;
    const FileSystemRights Block = FileSystemRights.Write | FileSystemRights.Delete |
        FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;

    public WorkspaceLease(string workspace, bool write) {
        root = Path.GetFullPath(workspace).TrimEnd('\\');
        if (root.Length < 4 || root[1] != ':' || root[2] != '\\')
            throw new IOException("sandbox requires a local project directory, not a volume root");
        writable = write;
        byte[] bytes = Guid.NewGuid().ToByteArray();
        Id = new SecurityIdentifier(Prefix + BitConverter.ToUInt32(bytes, 0) + "-" + BitConverter.ToUInt32(bytes, 4)
            + "-" + BitConverter.ToUInt32(bytes, 8) + "-" + BitConverter.ToUInt32(bytes, 12));
        bool created;
        alive = new EventWaitHandle(false, EventResetMode.ManualReset, Live + Id.Value, out created);
        if (!created) { alive.Dispose(); throw new IOException("lease collision"); }
    }

    static bool Stale(SecurityIdentifier id) {
        if (!id.Value.StartsWith(Prefix, StringComparison.Ordinal) || id.Value.Split('-').Length != 10) return false;
        // Named objects disappear even on TerminateProcess. An inaccessible
        // marker does not prove the owner died, so never reclaim it.
        try { using (EventWaitHandle.OpenExisting(Live + id.Value)) return false; }
        catch (WaitHandleCannotBeOpenedException) { return true; }
        catch (UnauthorizedAccessException) { return false; }
    }

    // Avoid following junctions in the administrative paths we modify.
    static bool DirectoryPresent(string path, bool create, bool cleanup = false) {
        FileAttributes attr;
        try { attr = File.GetAttributes(path); }
        catch (FileNotFoundException) {
            if (!create) return false;
            Directory.CreateDirectory(path);
            attr = File.GetAttributes(path);
        }
        catch (DirectoryNotFoundException) {
            if (!create) return false;
            throw;
        }
        if ((attr & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
        {
            if (cleanup) return false; // never follow a redirected target during rollback
            throw new IOException("unsafe sandbox directory: " + path);
        }
        return true;
    }

    void Update(string path, AccessControlType? grant) {
        var acl = Directory.GetAccessControl(path, AccessControlSections.Access);
        bool changed = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
            var sid = (SecurityIdentifier)rule.IdentityReference;
            if (sid.Equals(Id) || Stale(sid)) {
                acl.RemoveAccessRuleSpecific(rule);
                changed = true;
            }
        }
        if (grant.HasValue) {
            var rights = grant == AccessControlType.Allow ? FileSystemRights.Modify : Block;
            acl.AddAccessRule(new FileSystemAccessRule(Id, rights, InheritanceFlags.ContainerInherit |
                InheritanceFlags.ObjectInherit, PropagationFlags.None, grant.Value));
            changed = true;
        }
        if (!changed) return;
        Directory.SetAccessControl(path, acl);
        var actual = Directory.GetAccessControl(path, AccessControlSections.Access);
        foreach (FileSystemAccessRule rule in actual.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
            if (!rule.IdentityReference.Equals(Id)) continue;
            if (grant == rule.AccessControlType) return;
            throw new IOException("unexpected workspace ACL after update: " + path);
        }
        if (grant.HasValue) throw new IOException("workspace ACL grant failed: " + path);
    }

    // Serialize ACL read/modify/write only. Commands themselves run in parallel.
    // Keep the lock common to nested worktrees since inheritance crosses roots.
    public void Change(bool acquire) {
        using (var gate = new Mutex(false, @"Global\JYSHarness-workspace-acl-v1")) {
            try { if (!gate.WaitOne(30000)) throw new TimeoutException("workspace ACL lock"); }
            catch (AbandonedMutexException) { /* lock acquired after a crash */ }
            try {
                if (!DirectoryPresent(root, false)) throw new IOException("workspace missing");
                bool write = acquire && writable;
                string config = Path.Combine(root, ".harness");
                string local = Path.Combine(root, ".jysharness");
                string temp = Path.Combine(config, "tmp");
                // Install guards before allowing writes. Revoke root first.
                if (!acquire) Update(root, null);
                if (DirectoryPresent(config, write, !acquire)) {
                    Update(config, write ? AccessControlType.Deny : (AccessControlType?)null);
                    if (DirectoryPresent(temp, write, !acquire)) Update(temp, write ? AccessControlType.Allow : (AccessControlType?)null);
                }
                if (DirectoryPresent(local, write, !acquire)) Update(local, write ? AccessControlType.Deny : (AccessControlType?)null);
                if (acquire) Update(root, writable ? AccessControlType.Allow : AccessControlType.Deny);
            } finally { gate.ReleaseMutex(); }
        }
    }

    public void Dispose() {
        try { Change(false); }
        finally { alive.Dispose(); }
    }
}

static class Program {
    const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100;
    const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const int JobObjectExtendedLimitInformation = 9;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000, CREATE_NO_WINDOW = 0x08000000;
    const uint DISABLE_MAX_PRIVILEGE = 1, WRITE_RESTRICTED = 8;

    static int Main(string[] args) {
        try {
            if (args.Length == 2 && args[0] == "--sweep") {
                using (new WorkspaceLease(args[1], false)) { }
                return 0;
            }
            int memory = 0, procs = 0, parentPid = 0;
            string root = null, cwd = null, mode = null;
            int i = 0;
            while (i < args.Length && args[i] != "--") {
                string option = args[i++], value = args[i++];
                switch (option) {
                    case "--memory": memory = int.Parse(value); break;
                    case "--procs": procs = int.Parse(value); break;
                    case "--parent": parentPid = int.Parse(value); break;
                    case "--workspace": root = value; break;
                    case "--cwd": cwd = value; break;
                    case "--mode": mode = value; break;
                    default: throw new ArgumentException("unknown option " + option);
                }
            }
            if (++i >= args.Length || memory <= 0 || procs <= 0 || cwd == null || root == null ||
                (mode != "workspace-write" && mode != "read-only")) throw new ArgumentException("invalid sandbox plan");
            IntPtr parent = Native.OpenProcess(0x100000 /* SYNCHRONIZE */, false, parentPid);
            if (parent == IntPtr.Zero) throw new Win32Exception();
            try {
                using (var lease = new WorkspaceLease(root, mode == "workspace-write")) {
                    lease.Change(true);
                    return Run(new List<string>(args).GetRange(i, args.Length - i), cwd, lease.Id, parent, memory, procs);
                }
            } finally { Native.CloseHandle(parent); }
        } catch (Exception e) {
            Console.Error.WriteLine("jys-sandbox: " + e.Message);
            return 125;
        }
    }

    static IntPtr RestrictedToken(SecurityIdentifier id) {
        IntPtr source, token = IntPtr.Zero;
        if (!Native.OpenProcessToken(Native.GetCurrentProcess(), 0x8b, out source)) throw new Win32Exception();
        // World and Restricted Code are required for Windows runtime objects.
        // Locations already writable to these groups may also be writable.
        string[] ids = { id.Value, "S-1-1-0", "S-1-5-12" };
        var groups = new Native.SidAttr[ids.Length];
        try {
            for (int i = 0; i < groups.Length; i++)
                if (!Native.ConvertStringSidToSid(ids[i], out groups[i].sid)) throw new Win32Exception();
            if (!Native.CreateRestrictedToken(source, WRITE_RESTRICTED | DISABLE_MAX_PRIVILEGE, 0, IntPtr.Zero,
                0, IntPtr.Zero, (uint)groups.Length, groups, out token)) throw new Win32Exception();

            // New kernel objects need access for BOTH passes of the check.
            var acl = new RawAcl(2, 3);
            using (var user = WindowsIdentity.GetCurrent()) {
                foreach (var sid in new[] { id, user.User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
                    acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
                        0x10000000 /* GENERIC_ALL */, sid, false, null));
            }
            byte[] data = new byte[acl.BinaryLength];
            acl.GetBinaryForm(data, 0);
            IntPtr buffer = Marshal.AllocHGlobal(IntPtr.Size + data.Length);
            try {
                IntPtr dacl = IntPtr.Add(buffer, IntPtr.Size);
                Marshal.WriteIntPtr(buffer, dacl);
                Marshal.Copy(data, 0, dacl, data.Length);
                if (!Native.SetTokenInformation(token, 6 /* TokenDefaultDacl */, buffer, (uint)IntPtr.Size))
                    throw new Win32Exception();
            } finally { Marshal.FreeHGlobal(buffer); }
            return token;
        } catch {
            if (token != IntPtr.Zero) Native.CloseHandle(token);
            throw;
        } finally {
            Native.CloseHandle(source);
            foreach (var group in groups) if (group.sid != IntPtr.Zero) Native.LocalFree(group.sid);
        }
    }

    static int Run(List<string> cmd, string cwd, SecurityIdentifier id, IntPtr parent, int memory, int procs) {
        var si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(si);
        si.StartupInfo.dwFlags = 0x100; // STARTF_USESTDHANDLES
        si.StartupInfo.hStdInput = Native.GetStdHandle(-10);
        si.StartupInfo.hStdOutput = Native.GetStdHandle(-11);
        si.StartupInfo.hStdError = Native.GetStdHandle(-12);
        var pi = new PROCESS_INFORMATION();
        IntPtr token = RestrictedToken(id);
        IntPtr job = IntPtr.Zero;
        try {
            job = CreateLimitedJob(memory, procs);
            // Bind the job atomically at creation. Killing a launcher between
            // CreateProcess(CREATE_SUSPENDED) and AssignProcess leaks a process.
            IntPtr bytes = IntPtr.Zero;
            Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            IntPtr list = Marshal.AllocHGlobal(bytes);
            IntPtr jobPtr = Marshal.AllocHGlobal(IntPtr.Size);
            try {
                Marshal.WriteIntPtr(jobPtr, job);
                if (!Native.InitializeProcThreadAttributeList(list, 1, 0, ref bytes)) throw new Win32Exception();
                si.lpAttributeList = list;
                if (!Native.UpdateProcThreadAttribute(list, 0, (IntPtr)0x2000D /* PROC_THREAD_ATTRIBUTE_JOB_LIST */,
                    jobPtr, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
                if (!Native.CreateProcessAsUser(token, null, Quote(cmd), IntPtr.Zero, IntPtr.Zero, true,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, IntPtr.Zero, cwd, ref si, out pi))
                    throw new Win32Exception();
            } finally {
                if (si.lpAttributeList != IntPtr.Zero) Native.DeleteProcThreadAttributeList(list);
                Marshal.FreeHGlobal(jobPtr);
                Marshal.FreeHGlobal(list);
            }
            uint result = Native.WaitForMultipleObjects(2, new[] { pi.hProcess, parent }, false, uint.MaxValue);
            if (result == 1) return 125; // Harness exited: close job before releasing ACLs
            uint code;
            if (result != 0 || !Native.GetExitCodeProcess(pi.hProcess, out code)) throw new Win32Exception();
            return (int)code;
        } finally {
            if (job != IntPtr.Zero) Native.CloseHandle(job);
            if (pi.hThread != IntPtr.Zero) Native.CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) Native.CloseHandle(pi.hProcess);
            Native.CloseHandle(token);
        }
    }

    static IntPtr CreateLimitedJob(int memoryMb, int maxProcs) {
        IntPtr job = Native.CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (memoryMb > 0) {
            flags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY;
            info.ProcessMemoryLimit = (UIntPtr)((ulong)memoryMb * 1024UL * 1024UL);
            info.JobMemoryLimit = (UIntPtr)((ulong)memoryMb * 1024UL * 1024UL);
        }
        if (maxProcs > 0) {
            flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            info.BasicLimitInformation.ActiveProcessLimit = (uint)maxProcs;
        }
        info.BasicLimitInformation.LimitFlags = flags;
        int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr ptr = Marshal.AllocHGlobal(len);
        Marshal.StructureToPtr(info, ptr, false);
        bool ok = Native.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)len);
        Marshal.FreeHGlobal(ptr);
        if (!ok) { Native.CloseHandle(job); throw new IOException("SetInformationJobObject failed"); }
        return job;
    }

    static StringBuilder Quote(List<string> cmd) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < cmd.Count; i++) {
            if (i > 0) sb.Append(' ');
            string s = cmd[i];
            if (s.Length > 0 && s.IndexOf(' ') < 0 && s.IndexOf('"') < 0) { sb.Append(s); continue; }
            sb.Append('"');
            int bs = 0;
            foreach (char c in s) {
                if (c == '\\') { bs++; continue; }
                if (c == '"') { sb.Append(new string('\\', bs * 2 + 1)); sb.Append('"'); bs = 0; continue; }
                if (bs > 0) { sb.Append(new string('\\', bs)); bs = 0; }
                sb.Append(c);
            }
            if (bs > 0) sb.Append(new string('\\', bs * 2));
            sb.Append('"');
        }
        return sb;
    }
}
