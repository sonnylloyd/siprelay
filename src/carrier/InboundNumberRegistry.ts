import { Labels } from '../constants/labels';

export interface DiscoveredInboundNumbers {
  readonly domain: string;
  readonly carrier?: string;
  readonly numbers: readonly string[];
  readonly valid: boolean;
}
/** Discovery adapters supply assignments; carrier routing has no dependency on Docker. */
export interface InboundNumberSource {
  getAssignments(): readonly DiscoveredInboundNumbers[];
  isDomainAmbiguous?(domain: string): boolean;
}
export class InboundNumberRegistry implements InboundNumberSource {
  private readonly domains = new Map<string, string>();
  private readonly assignments = new Map<string, DiscoveredInboundNumbers>();
  replace(
    owner: string,
    assignment: DiscoveredInboundNumbers | undefined,
    domain = assignment?.domain,
  ): void {
    if (domain) this.domains.set(owner, domain.toLowerCase());
    else this.domains.delete(owner);
    if (assignment) this.assignments.set(owner, assignment);
    else this.assignments.delete(owner);
  }
  remove(owner: string): void {
    this.assignments.delete(owner);
    this.domains.delete(owner);
  }
  reconcile(activeOwners: ReadonlySet<string>): void {
    for (const owner of this.domains.keys())
      if (!activeOwners.has(owner)) this.remove(owner);
  }
  isDomainAmbiguous(domain: string): boolean {
    return (
      [...this.domains.values()].filter((value) => value === domain).length > 1
    );
  }
  getAssignments(): readonly DiscoveredInboundNumbers[] {
    return [...this.assignments.values()];
  }
}

/** Both labels absent means legacy/config fallback. Present but invalid is an explicit blocked assignment. */
export function inboundNumbersFromLabels(
  domain: string,
  labels: Readonly<Record<string, string>>,
): DiscoveredInboundNumbers | undefined {
  const rawCarrier = labels[Labels.SIP_PROXY_INBOUND_CARRIER];
  const rawNumbers = labels[Labels.SIP_PROXY_INBOUND_NUMBERS];
  if (rawCarrier === undefined && rawNumbers === undefined) return;
  const carrier = rawCarrier?.trim();
  const numbers =
    typeof rawNumbers === 'string'
      ? rawNumbers.split(',').map((value) => value.trim())
      : [];
  const valid =
    /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(domain.toLowerCase()) &&
    typeof carrier === 'string' &&
    /^[a-z0-9_-]{1,64}$/.test(carrier) &&
    numbers.length > 0 &&
    numbers.length <= 10000 &&
    numbers.every((value) => /^\+?[1-9][0-9]{5,14}$/.test(value)) &&
    new Set(numbers).size === numbers.length;
  return {
    domain: domain.toLowerCase(),
    ...(carrier ? { carrier } : {}),
    numbers,
    valid,
  };
}
