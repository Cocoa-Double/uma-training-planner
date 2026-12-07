/**
 * 인벤 DB 와 로컬 data/*.json 을 비교해 "없는 데이터만" 추가하는 증분 동기화 스크립트.
 *
 * - 캐릭터: 목록 페이지의 ID 중 characters.json 에 없는 것만 상세 페이지 크롤 → 추가
 * - 레이스: 레이스 목록 전체를 파싱한 뒤 (이름 + 시기 + 학년) 기준으로 races.json 에 없는 것만 추가
 *   - 기존 항목(image 필드 포함)은 그대로 유지
 *   - 신규 레이스는 gametora-races.json 의 name_ko 로 배너 이미지 매칭 시도
 *
 * 사용법:
 *   npx tsx scraper/sync-new-data.ts            # 캐릭터 + 레이스
 *   npx tsx scraper/sync-new-data.ts --dry-run  # 무엇이 추가될지만 출력, 파일 저장 안 함
 *   npx tsx scraper/sync-new-data.ts --chara    # 캐릭터만
 *   npx tsx scraper/sync-new-data.ts --race     # 레이스만
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHtml, sleep } from "./utils.js";
import { parseCharacterList } from "./parse-character-list.js";
import { parseCharacterDetail } from "./parse-character-detail.js";
import { parseRaces } from "./parse-races.js";
import { downloadImage } from "./download-image.js";
import type { Character } from "../src/types/character.js";
import type { Race } from "../src/types/race.js";

const CHARA_LIST_URL = "https://uma.inven.co.kr/db/chara/";
const CHARA_DETAIL_URL = (id: string) => `https://uma.inven.co.kr/db/chara/${id}`;
const RACE_LIST_URL = "https://uma.inven.co.kr/db/race/";

const CHARACTERS_PATH = "data/characters.json";
const RACES_PATH = "data/races.json";
const GAMETORA_PATH = "data/gametora-races.json";
const CHARA_IMAGE_DIR = "public/images/chara";
const RACE_IMAGE_DIR = "public/images/race";

const REQUEST_DELAY_MS = 800;

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const ONLY_CHARA = args.has("--chara");
const ONLY_RACE = args.has("--race");
const RUN_CHARA = ONLY_CHARA || !ONLY_RACE;
const RUN_RACE = ONLY_RACE || !ONLY_CHARA;

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf-8")) as T;
}

function writeJsonWithBackup(path: string, data: unknown): void {
  const backupPath = path.replace(/\.json$/, ".before-sync.json");
  if (existsSync(path)) copyFileSync(path, backupPath);
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
  console.log(`  저장: ${path} (이전 버전: ${backupPath})`);
}

// ─── 캐릭터 ─────────────────────────────────────

async function syncCharacters(): Promise<void> {
  console.log("\n=== 캐릭터 동기화 ===");

  const existing = readJson<Character[]>(CHARACTERS_PATH, []);
  const existingIds = new Set(existing.map((c) => c.id));
  console.log(`로컬: ${existing.length}명`);

  const listHtml = await fetchHtml(CHARA_LIST_URL);
  const entries = parseCharacterList(listHtml);
  console.log(`인벤: ${entries.length}명`);

  const missing = entries.filter((e) => !existingIds.has(e.id));
  console.log(`신규: ${missing.length}명`);
  if (missing.length === 0) return;

  if (DRY_RUN) {
    for (const e of missing) console.log(`  + ${e.id}`);
    return;
  }

  mkdirSync(CHARA_IMAGE_DIR, { recursive: true });
  const added: Character[] = [];
  const failed: string[] = [];

  for (let i = 0; i < missing.length; i++) {
    const { id, iconUrl } = missing[i];
    const progress = `[${i + 1}/${missing.length}]`;

    try {
      await sleep(REQUEST_DELAY_MS);
      const detailUrl = CHARA_DETAIL_URL(id);
      const detailHtml = await fetchHtml(detailUrl);
      const character = parseCharacterDetail(id, detailHtml, detailUrl, iconUrl);

      if (!character) {
        console.warn(`${progress} 파싱 실패: ${id}`);
        failed.push(id);
        continue;
      }

      const iconWebPath = await downloadImage(character.images.icon, CHARA_IMAGE_DIR, `${id}_icon`);
      const casualWebPath = character.images.casual
        ? await downloadImage(character.images.casual, CHARA_IMAGE_DIR, `${id}_casual`)
        : null;
      const raceWebPath = character.images.race
        ? await downloadImage(character.images.race, CHARA_IMAGE_DIR, `${id}_race`)
        : null;

      character.images = {
        icon: iconWebPath ?? character.images.icon,
        casual: casualWebPath,
        race: raceWebPath,
      };

      added.push(character);
      console.log(`${progress} ✓ ${character.fullName}`);
    } catch (err) {
      console.error(`${progress} ✗ ${id}:`, err instanceof Error ? err.message : err);
      failed.push(id);
    }
  }

  if (added.length > 0) {
    const merged = [...existing, ...added].sort((a, b) => a.id.localeCompare(b.id));
    writeJsonWithBackup(CHARACTERS_PATH, merged);
  }

  console.log(`캐릭터 추가 ${added.length}명, 실패 ${failed.length}명`);
  if (failed.length > 0) console.log(`  실패 ID: ${failed.join(", ")}`);
}

// ─── 레이스 ─────────────────────────────────────

interface GametoraRace {
  banner_id: number;
  name_ko: string;
  unreleased_servers?: string[];
}

/** 레이스 동일성 판단 키: 이름 + 시기 + 출전 가능 학년 */
function raceKey(r: Race): string {
  return `${r.name}|${r.turn.month}-${r.turn.half}|${[...r.eligibleClasses].sort().join("/")}`;
}

function buildBannerMap(): Map<string, number> {
  const gametora = readJson<GametoraRace[]>(GAMETORA_PATH, []);
  const map = new Map<string, number>();
  for (const gt of gametora) {
    if (!gt.name_ko || !gt.banner_id) continue;
    if (gt.unreleased_servers?.includes("ko")) continue;
    if (!map.has(gt.name_ko)) map.set(gt.name_ko, gt.banner_id);
  }
  return map;
}

async function syncRaces(): Promise<void> {
  console.log("\n=== 레이스 동기화 ===");

  const existing = readJson<Race[]>(RACES_PATH, []);
  const existingKeys = new Set(existing.map(raceKey));
  const usedIds = new Set(existing.map((r) => r.id));
  console.log(`로컬: ${existing.length}개`);

  const html = await fetchHtml(RACE_LIST_URL);
  const crawled = parseRaces(html);
  console.log(`인벤: ${crawled.length}개`);

  const bannerByName = buildBannerMap();
  const added: Race[] = [];
  const noImage: string[] = [];

  for (const race of crawled) {
    if (existingKeys.has(raceKey(race))) continue;

    // 이름 기반 ID 가 기존과 충돌하면 시기 접미사로 구분
    let id = race.id;
    if (usedIds.has(id)) {
      id = `${race.id}-${race.turn.month}-${race.turn.half}`;
      console.warn(`  ! ID 충돌 → ${id} (${race.name})`);
    }
    usedIds.add(id);

    const next: Race = { ...race, id };

    const bannerId = bannerByName.get(race.name);
    if (bannerId && existsSync(join(RACE_IMAGE_DIR, `${bannerId}.png`))) {
      next.image = `/images/race/${bannerId}.png`;
    } else {
      noImage.push(bannerId ? `${race.name} (banner_id ${bannerId}, 파일 없음)` : `${race.name} (GameTora 매핑 없음)`);
    }

    added.push(next);
    existingKeys.add(raceKey(next));
  }

  // 인벤에서 사라진 레이스는 삭제하지 않고 보고만
  const crawledKeys = new Set(crawled.map(raceKey));
  const vanished = existing.filter((r) => !crawledKeys.has(raceKey(r)));

  console.log(`신규: ${added.length}개`);
  for (const r of added) {
    console.log(`  + [${r.grade}] ${r.name} (${r.eligibleClasses.join("/") || "학년 없음"} ${r.turn.month}월 ${r.turn.half === 1 ? "전반" : "후반"})`);
  }
  if (noImage.length > 0) {
    console.log(`이미지 없는 신규 레이스 ${noImage.length}개 (등급 색 배경으로 표시됨):`);
    for (const n of noImage) console.log(`  - ${n}`);
  }
  if (vanished.length > 0) {
    console.log(`인벤 목록에 없는 기존 레이스 ${vanished.length}개 (유지함):`);
    for (const r of vanished) console.log(`  ? ${r.name} (${r.turn.month}월 ${r.turn.half === 1 ? "전반" : "후반"})`);
  }

  if (DRY_RUN || added.length === 0) return;
  writeJsonWithBackup(RACES_PATH, [...existing, ...added]);
}

// ─── main ─────────────────────────────────────

async function main() {
  console.log(`=== 신규 데이터 동기화${DRY_RUN ? " (dry-run)" : ""} ===`);
  if (RUN_CHARA) await syncCharacters();
  if (RUN_RACE) await syncRaces();
  console.log("\n완료.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
