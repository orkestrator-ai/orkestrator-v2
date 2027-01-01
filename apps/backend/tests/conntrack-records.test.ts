import { describe, expect, test } from "bun:test";
import { directQueryPorts } from "./conntrack-records";

const RESOLVER = "127.0.0.11";

describe("the DNS queries in conntrack's list", () => {
  test("are found with and without a reply, and with accounting counters", () => {
    const records = [
      "conntrack v1.4.8 (conntrack-tools): 4 flow entries have been shown.",
      "udp      17 29 src=127.0.0.1 dst=127.0.0.11 sport=20001 dport=53 src=127.0.0.11 dst=127.0.0.1 sport=36898 dport=20001 mark=0 use=1",
      "udp      17 29 src=127.0.0.1 dst=127.0.0.11 sport=20002 dport=53 [UNREPLIED] src=127.0.0.11 dst=127.0.0.1 sport=36898 dport=20002 mark=0 use=1",
      "udp      17 29 src=127.0.0.1 dst=127.0.0.11 sport=20003 dport=53 packets=1 bytes=87 src=127.0.0.11 dst=127.0.0.1 sport=36898 dport=20003 packets=1 bytes=256 mark=0 use=1",
      "udp      17 29 src=127.0.0.1 dst=127.0.0.11 sport=20004 dport=53 packets=1 bytes=87 [UNREPLIED] src=127.0.0.11 dst=127.0.0.1 sport=36898 dport=20004 packets=0 bytes=0 mark=0 use=1",
    ].join("\n");
    expect(directQueryPorts(records, RESOLVER)).toEqual([20001, 20002, 20003, 20004]);
  });

  test("leave out a client's redirected query, another resolver and another port", () => {
    const records = [
      "udp      17 29 src=127.0.0.1 dst=127.0.0.11 sport=40001 dport=53 packets=1 bytes=87 src=127.0.0.1 dst=127.0.0.1 sport=31453 dport=40001 packets=1 bytes=90 mark=0 use=1",
      "udp      17 29 src=172.20.0.2 dst=192.0.2.53 sport=40002 dport=53 src=192.0.2.53 dst=172.20.0.2 sport=53 dport=40002 mark=0 use=1",
      "udp      17 29 src=127.0.0.1 dst=127.0.0.11 sport=40003 dport=5353 src=127.0.0.11 dst=127.0.0.1 sport=5353 dport=40003 mark=0 use=1",
      "",
    ].join("\n");
    expect(directQueryPorts(records, RESOLVER)).toEqual([]);
  });
});
