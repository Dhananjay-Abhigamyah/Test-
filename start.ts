// Trend analytics engine for the Buyer Judgment Engine.
// Parses the kurta CSV and applies the disagreement-classification rules.

export type Buzz = "High" | "Medium" | "Low";

export interface Row {
  name: string;
  brand: string;
  price: number | null;
  ratingCount: number | null;
  avgRating: number | null;
  topShape: string;
  neck: string;
  mainTrend: string;
  fabric: string;
  buzz: Buzz | null;
  notes: string;
}

export type Tag =
  | "Perfect Alignment"
  | "Overhyped Trap"
  | "Quiet Champion"
  | "Unknown Bet"
  | "Illusion of Demand"
  | "Steady"
  | "Cold";

// -------- CSV parser (handles quoted fields with embedded commas) --------
function parseCSV(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (c === "\r") {
        // ignore
      } else {
        field += c;
      }
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const numOrNull = (s: string): number | null => {
  if (!s || s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

export function parseRows(csvText: string): Row[] {
  const grid = parseCSV(csvText);
  if (grid.length < 2) return [];
  const header = grid[0].map((h) => h.trim());
  const idx = (name: string) => header.indexOf(name);
  const i = {
    name: idx("name"),
    brand: idx("brand"),
    price: idx("price"),
    ratingCount: idx("ratingCount"),
    avg_rating: idx("avg_rating"),
    top: idx("Top Shape"),
    neck: idx("Neck"),
    trend: idx("Main Trend"),
    fabric: idx("Fabric"),
    buzz: idx("global_buzz_score"),
    notes: idx("store_floor_notes"),
  };
  const out: Row[] = [];
  for (let r = 1; r < grid.length; r++) {
    const g = grid[r];
    if (!g || g.length < header.length - 2) continue;
    const buzzRaw = (g[i.buzz] || "").trim();
    const buzz =
      buzzRaw === "High" || buzzRaw === "Medium" || buzzRaw === "Low"
        ? (buzzRaw as Buzz)
        : null;
    out.push({
      name: g[i.name] ?? "",
      brand: (g[i.brand] ?? "").trim(),
      price: numOrNull(g[i.price]),
      ratingCount: numOrNull(g[i.ratingCount]),
      avgRating: numOrNull(g[i.avg_rating]),
      topShape: (g[i.top] ?? "").trim(),
      neck: (g[i.neck] ?? "").trim(),
      mainTrend: (g[i.trend] ?? "").trim(),
      fabric: (g[i.fabric] ?? "").trim(),
      buzz,
      notes: g[i.notes] ?? "",
    });
  }
  return out;
}

// -------- Tagging (defined in the spec) --------
export function tagRow(r: Row): Tag {
  const { buzz, avgRating, ratingCount } = r;
  if (avgRating == null && buzz === "High") return "Unknown Bet";
  if (buzz === "High" && avgRating != null && avgRating < 3.9) return "Overhyped Trap";
  if (buzz === "High" && avgRating != null && avgRating >= 4.0) return "Perfect Alignment";
  if (
    buzz === "Low" &&
    avgRating != null &&
    avgRating >= 4.0 &&
    ratingCount != null &&
    ratingCount > 500
  )
    return "Quiet Champion";
  if (avgRating != null && avgRating < 3.8 && (ratingCount ?? 0) > 5000)
    return "Illusion of Demand";
  if (avgRating != null && avgRating >= 3.9) return "Steady";
  return "Cold";
}

// -------- Filters --------
export interface Filters {
  topShape: string | "All";
  fabric: string | "All";
  brand: string | "All";
  priceMin: number;
  priceMax: number;
}

export function applyFilters(rows: Row[], f: Filters): Row[] {
  return rows.filter((r) => {
    if (f.topShape !== "All" && r.topShape !== f.topShape) return false;
    if (f.fabric !== "All" && r.fabric !== f.fabric) return false;
    if (f.brand !== "All" && r.brand !== f.brand) return false;
    if (r.price != null && (r.price < f.priceMin || r.price > f.priceMax)) return false;
    return true;
  });
}

// -------- Cell aggregation (Top Shape × Main Trend × Fabric) --------
export interface TrendCell {
  key: string;
  topShape: string;
  mainTrend: string;
  fabric: string;
  uniqueBrands: number;
  totalRatings: number;
  weightedRating: number; // ratingCount-weighted avg
  meanRating: number;
  skuCount: number;
  avgPrice: number;
  unknownCount: number;
  buzzHigh: number;
  buzzMed: number;
  buzzLow: number;
  tagCounts: Record<Tag, number>;
  dominantTag: Tag;
  rows: Row[];
}

const emptyTagCounts = (): Record<Tag, number> => ({
  "Perfect Alignment": 0,
  "Overhyped Trap": 0,
  "Quiet Champion": 0,
  "Unknown Bet": 0,
  "Illusion of Demand": 0,
  Steady: 0,
  Cold: 0,
});

export function buildCells(rows: Row[]): TrendCell[] {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.mainTrend || !r.topShape || !r.fabric) continue;
    const k = `${r.topShape}||${r.mainTrend}||${r.fabric}`;
    const arr = groups.get(k);
    if (arr) arr.push(r);
    else groups.set(k, [r]);
  }
  const cells: TrendCell[] = [];
  for (const [key, rs] of groups) {
    const brands = new Set<string>();
    let totalRatings = 0;
    let weightedSum = 0;
    let weightDen = 0;
    let ratingSum = 0;
    let ratingN = 0;
    let priceSum = 0;
    let priceN = 0;
    let unknown = 0;
    let bH = 0,
      bM = 0,
      bL = 0;
    const tagCounts = emptyTagCounts();
    for (const r of rs) {
      if (r.brand) brands.add(r.brand);
      if (r.ratingCount != null) totalRatings += r.ratingCount;
      if (r.avgRating != null) {
        ratingSum += r.avgRating;
        ratingN++;
        if (r.ratingCount != null) {
          weightedSum += r.avgRating * r.ratingCount;
          weightDen += r.ratingCount;
        }
      } else {
        unknown++;
      }
      if (r.price != null) {
        priceSum += r.price;
        priceN++;
      }
      if (r.buzz === "High") bH++;
      else if (r.buzz === "Medium") bM++;
      else if (r.buzz === "Low") bL++;
      tagCounts[tagRow(r)]++;
    }
    // dominant tag (priority: signal-bearing tags over Steady/Cold)
    const priority: Tag[] = [
      "Overhyped Trap",
      "Quiet Champion",
      "Perfect Alignment",
      "Illusion of Demand",
      "Unknown Bet",
      "Steady",
      "Cold",
    ];
    let dominantTag: Tag = "Cold";
    let dominantCount = -1;
    for (const t of priority) {
      if (tagCounts[t] > dominantCount && tagCounts[t] > 0) {
        dominantCount = tagCounts[t];
        dominantTag = t;
      }
    }
    const [topShape, mainTrend, fabric] = key.split("||");
    cells.push({
      key,
      topShape,
      mainTrend,
      fabric,
      uniqueBrands: brands.size,
      totalRatings,
      weightedRating: weightDen > 0 ? weightedSum / weightDen : 0,
      meanRating: ratingN > 0 ? ratingSum / ratingN : 0,
      skuCount: rs.length,
      avgPrice: priceN > 0 ? priceSum / priceN : 0,
      unknownCount: unknown,
      buzzHigh: bH,
      buzzMed: bM,
      buzzLow: bL,
      tagCounts,
      dominantTag,
      rows: rs,
    });
  }
  return cells;
}

// -------- White-space rule (the Holy Grail) --------
export function findWhiteSpace(cells: TrendCell[]): TrendCell[] {
  if (cells.length === 0) return [];
  const brandsSorted = [...cells].map((c) => c.uniqueBrands).sort((a, b) => a - b);
  const p25 = brandsSorted[Math.floor(brandsSorted.length * 0.25)] || 1;
  return cells
    .filter((c) => c.uniqueBrands <= p25 && c.weightedRating >= 4.2 && c.totalRatings >= 1000)
    .sort((a, b) => b.weightedRating - a.weightedRating);
}

export function quadrantOf(cell: TrendCell, satMedian: number, ratingMedian: number) {
  const lowSat = cell.uniqueBrands <= satMedian;
  const highRating = cell.weightedRating >= ratingMedian;
  if (lowSat && highRating) return "Invest";
  if (!lowSat && !highRating) return "Avoid";
  if (lowSat && !highRating) return "Investigate";
  return "Monitor";
}

export const TAG_COLOR: Record<Tag, string> = {
  "Perfect Alignment": "var(--ht-success)",
  "Overhyped Trap": "var(--ht-risk)",
  "Quiet Champion": "var(--ht-warning)",
  "Unknown Bet": "var(--ht-accent)",
  "Illusion of Demand": "var(--ht-risk)",
  Steady: "var(--ht-muted)",
  Cold: "var(--ht-muted)",
};
