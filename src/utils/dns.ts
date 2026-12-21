// DNS checks for a new <id>.<domain> address.
//
// Looking a name up before its record exists makes resolvers cache "not found"
// (30 minutes for this domain), so the site then looks down after the record is
// added. These checks ask the domain's own name servers directly, which caches
// nothing anywhere.

async function dig(args: string[]): Promise<string> {
  let out: Deno.CommandOutput;
  try {
    out = await new Deno.Command("dig", { args, stdout: "piped", stderr: "piped" }).output();
  } catch {
    throw new Error("could not run dig (install the dnsutils package)");
  }
  return new TextDecoder().decode(out.stdout);
}

/** The A record a name server answers with; [] when it says there is none; null when it gives no usable answer. */
export function parseDigAnswer(output: string): string[] | null {
  const status = output.match(/status: ([A-Z]+)/)?.[1];
  if (status === "NXDOMAIN") return [];
  if (status !== "NOERROR") return null;
  return output.split("\n")
    .filter((l) => !l.startsWith(";"))
    .map((l) => l.trim().match(/\sIN\s+A\s+(\d+\.\d+\.\d+\.\d+)$/)?.[1])
    .filter((ip): ip is string => ip !== undefined);
}

const isPrivate = (ip: string) =>
  /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);

async function publicIps(): Promise<string[]> {
  const out = await new Deno.Command("hostname", { args: ["-I"], stdout: "piped" }).output();
  return new TextDecoder().decode(out.stdout).trim().split(/\s+/)
    .filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !isPrivate(ip));
}

/** Throws, saying what to fix, unless <id>.<domain> has an A record for this machine. */
export async function requireDnsPointsHere(id: string, domain: string): Promise<void> {
  const name = `${id}.${domain}`;
  const mine = await publicIps();
  if (mine.length === 0) throw new Error("could not find this server's public IP address (hostname -I)");

  const nameServers = (await dig(["+short", "+time=3", "+tries=2", "NS", domain]))
    .split("\n").map((l) => l.trim()).filter((l) => l.endsWith("."));
  if (nameServers.length === 0) throw new Error(`could not find the name servers for ${domain}`);

  let records: string[] | null = null;
  for (const ns of nameServers) {
    records = parseDigAnswer(
      await dig(["+norecurse", "+time=3", "+tries=1", "+noall", "+comments", "+answer", `@${ns}`, "A", name]),
    );
    if (records !== null) break;
  }
  if (records === null) throw new Error(`none of ${domain}'s name servers answered, so ${name} could not be checked`);
  if (records.length === 0) {
    throw new Error(
      `${name} has no DNS A record yet. Create one: name ${id}, pointing to ${mine[0]}. ` +
        `Don't open the address until it exists. (Or pass --no-public for a copy without a public address)`,
    );
  }
  const elsewhere = records.filter((ip) => !mine.includes(ip));
  if (elsewhere.length > 0) {
    throw new Error(
      `${name} points to ${elsewhere.join(", ")}, not to this server (${mine[0]}). Fix its DNS A record, or pass --no-public`,
    );
  }
}
