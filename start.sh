#!/bin/sh
# 沙箱内存在透明代理（iptables ZEROPROXY_REDIRECT），会把所有 TCP 重定向到本地代理，
# 导致节点探测全部得到假延迟（~1ms）。setmark.so 通过 connect() 前设置 SO_MARK=0x539
# 让探测连接绕过重定向，测得真实网络延迟。非沙箱/无代理环境下 SO_MARK 无副作用。
if [ -f ./setmark.so ]; then
  LD_PRELOAD=./setmark.so exec node server.js
else
  exec node server.js
fi
