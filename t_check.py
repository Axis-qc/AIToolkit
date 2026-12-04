import sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
sys.path.insert(0, r"G:\games\AIToolkit\backend")
from app import mcp_server
ts = mcp_server.mcp.settings.transport_security
print("保护开关:", ts.enable_dns_rebinding_protection)
print("allowed_hosts:", ts.allowed_hosts)
print()
from mcp.server.transport_security import TransportSecurityMiddleware
mw = TransportSecurityMiddleware(ts)
for h in ["192.168.1.207:18000", "qiancheng:18000", "localhost:18000", "127.0.0.1:18000", "1.2.3.4:18000"]:
    print(f"  {h:24} -> {'PASS' if mw._validate_host(h) else 'REJECT'}")
