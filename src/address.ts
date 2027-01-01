function octets(value: string): number[] | null {
	const parts = value.split(".");
	if (parts.length !== 4) return null;
	const numbers = parts.map(Number);
	return numbers.every((n, i) => n >= 0 && n <= 255 && String(n) === parts[i]) ? numbers : null;
}

export function isPrivateIPv4(value: string): boolean {
	const parts = octets(value);
	if (!parts) return false;
	const [a, b] = parts;
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isPublicIPv4(value: string): boolean {
	const parts = octets(value);
	if (!parts) return false;
	const [a, b, c] = parts;
	return !(
		isPrivateIPv4(value) ||
		a === 0 ||
		a === 127 ||
		a >= 224 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113)
	);
}

// Rate limits count a network, not one address: IPv4 by /24, IPv6 by /56.
export function networkOf(address: string): string {
	const ipv4 = octets(address);
	if (ipv4) return `${ipv4.slice(0, 3).join(".")}.0/24`;
	if (!URL.canParse(`http://[${address}]/`)) return "unknown";
	const [head, tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const words = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
	const prefix = words.slice(0, 4).map((word) => Number.parseInt(word, 16));
	prefix[3] &= 0xff00;
	return `${prefix.map((word) => word.toString(16)).join(":")}::/56`;
}
