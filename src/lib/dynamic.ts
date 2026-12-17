// Dynamic (generated-at-send-time) variables, e.g. {{$randomUUID}}, {{$timestamp}}.
// Resolved on the frontend and merged into the variable map sent to the backend,
// so a fresh value is produced each time the request is sent. The catalogue
// follows Postman's documented list, so imported collections work unchanged.

function uuid(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
}

const int = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)];
const digits = (n: number) => Array.from({ length: n }, () => int(0, 9)).join("");
const fromChars = (chars: string, n: number) => Array.from({ length: n }, () => chars[int(0, chars.length - 1)]).join("");
const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const many = <T,>(n: number, f: () => T) => Array.from({ length: n }, f);

const FIRST = ["James", "Mary", "Robert", "Patricia", "John", "Jennifer", "Michael", "Linda", "David", "Elizabeth", "William", "Barbara", "Richard", "Susan", "Joseph", "Jessica", "Thomas", "Sarah", "Charles", "Karen", "Ava", "Noah", "Mia", "Liam", "Zoe", "Kai", "Ivy", "Leo", "Nina", "Max", "Priya", "Arjun", "Mei", "Hiro", "Fatima", "Omar", "Sofia", "Mateo", "Amara", "Lars"];
const LAST = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez", "Wilson", "Anderson", "Thomas", "Taylor", "Moore", "Jackson", "Martin", "Lee", "Perez", "Thompson", "White", "Harris", "Clark", "Lewis", "Walker", "Hall", "Young", "Tan", "Kumar", "Nguyen", "Kim", "Sato", "Okafor", "Rossi", "Mueller", "Silva", "Novak"];
const PREFIX = ["Mr.", "Mrs.", "Ms.", "Miss", "Dr."];
const SUFFIX = ["Jr.", "Sr.", "I", "II", "III", "IV", "V", "MD", "DDS", "PhD", "DVM"];
const JOB_DESCRIPTOR = ["Lead", "Senior", "Direct", "Corporate", "Dynamic", "Future", "Product", "National", "Regional", "District", "Central", "Global", "Customer", "Investor", "Internal", "International", "Forward", "Legacy", "Principal", "Chief"];
const JOB_AREA = ["Solutions", "Program", "Brand", "Security", "Research", "Marketing", "Directives", "Implementation", "Integration", "Functionality", "Response", "Paradigm", "Tactics", "Identity", "Markets", "Group", "Division", "Applications", "Optimization", "Operations", "Infrastructure", "Intranet", "Communications", "Web", "Branding", "Quality", "Assurance", "Mobility", "Accounts", "Data", "Creative", "Configuration", "Accountability", "Interactions", "Factors", "Usability", "Metrics"];
const JOB_TYPE = ["Supervisor", "Associate", "Executive", "Liaison", "Officer", "Manager", "Engineer", "Specialist", "Director", "Coordinator", "Administrator", "Architect", "Analyst", "Designer", "Planner", "Orchestrator", "Technician", "Developer", "Producer", "Consultant", "Assistant", "Facilitator", "Agent", "Representative", "Strategist"];
const CITIES = ["London", "Paris", "Tokyo", "Singapore", "Sydney", "Toronto", "Berlin", "Madrid", "Rome", "Amsterdam", "Dublin", "Lisbon", "Seoul", "Mumbai", "Dubai", "Cape Town", "Nairobi", "Lagos", "Sao Paulo", "Mexico City", "Chicago", "Austin", "Seattle", "Denver", "Boston", "Vancouver", "Auckland", "Oslo", "Helsinki", "Prague", "Vienna", "Zurich", "Bangkok", "Jakarta", "Manila", "Hanoi", "Osaka", "Melbourne", "Lima", "Bogota"];
const STREET_WORD = ["Maple", "Oak", "Cedar", "Pine", "Elm", "Willow", "Birch", "Highland", "Park", "Lake", "Hill", "River", "Sunset", "Church", "Mill", "Station", "Victoria", "King", "Queen", "Market", ...LAST.slice(0, 20)];
const STREET_SUFFIX = ["Street", "Avenue", "Road", "Lane", "Drive", "Court", "Place", "Square", "Boulevard", "Way", "Terrace", "Crescent", "Parkway", "Circle", "Trail"];
const COUNTRIES: [string, string][] = [["United States", "US"], ["United Kingdom", "GB"], ["Singapore", "SG"], ["India", "IN"], ["Japan", "JP"], ["Germany", "DE"], ["France", "FR"], ["Australia", "AU"], ["Canada", "CA"], ["Brazil", "BR"], ["Mexico", "MX"], ["Spain", "ES"], ["Italy", "IT"], ["Netherlands", "NL"], ["Sweden", "SE"], ["Norway", "NO"], ["South Korea", "KR"], ["China", "CN"], ["Indonesia", "ID"], ["Malaysia", "MY"], ["Thailand", "TH"], ["Vietnam", "VN"], ["Philippines", "PH"], ["New Zealand", "NZ"], ["South Africa", "ZA"], ["Nigeria", "NG"], ["Kenya", "KE"], ["Egypt", "EG"], ["United Arab Emirates", "AE"], ["Ireland", "IE"], ["Portugal", "PT"], ["Switzerland", "CH"], ["Poland", "PL"], ["Argentina", "AR"], ["Chile", "CL"]];
const COLORS = ["red", "green", "blue", "yellow", "orange", "purple", "pink", "black", "white", "gray", "silver", "gold", "maroon", "olive", "lime", "teal", "navy", "fuchsia", "aqua", "indigo", "violet", "turquoise", "salmon", "orchid", "plum", "tan", "sky blue", "mint green", "lavender", "magenta", "cyan", "azure", "ivory"];
const ABBR = ["ADP", "AGP", "AI", "API", "CLI", "CSS", "EXE", "FTP", "GB", "HDD", "HEX", "HTTP", "IB", "JBOD", "JSON", "PCI", "PNG", "RAM", "RSS", "SAS", "SCSI", "SDD", "SDK", "SMS", "SMTP", "SQL", "SSL", "TCP", "THX", "USB", "XML", "XSS"];
const LOCALES = ["af", "ar", "az", "cs", "de", "el", "en", "es", "fa", "fi", "fr", "he", "hr", "hu", "hy", "id", "it", "ja", "ko", "lv", "nb", "ne", "nl", "pl", "pt", "ro", "ru", "sk", "sv", "tr", "uk", "vi", "zh"];
const USER_AGENTS = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
];
const COMPANY_SUFFIX = ["Inc", "LLC", "Group", "and Sons", "Ltd", "Corp", "Co"];
const BS_ADJ = ["clicks-and-mortar", "value-added", "vertical", "proactive", "robust", "revolutionary", "scalable", "leading-edge", "innovative", "intuitive", "strategic", "e-business", "mission-critical", "sticky", "one-to-one", "24/7", "end-to-end", "global", "B2B", "B2C", "granular", "frictionless", "virtual", "viral", "dynamic", "best-of-breed", "killer", "magnetic", "bleeding-edge", "web-enabled", "interactive", "real-time", "efficient", "distributed", "seamless", "extensible", "turn-key", "world-class", "open-source", "cross-platform", "synergistic", "out-of-the-box", "enterprise", "integrated", "impactful", "wireless", "transparent", "next-generation", "cutting-edge", "user-centric", "visionary", "ubiquitous", "plug-and-play", "collaborative", "holistic", "rich"];
const BS_BUZZ = ["synergize", "strategize", "empower", "engage", "whiteboard", "monetize", "orchestrate", "leverage", "maximize", "deliver", "streamline", "scale", "integrate", "implement", "reinvent", "transform", "embrace", "enable", "incubate", "facilitate", "architect", "iterate", "aggregate", "harness", "mesh", "drive", "grow", "incentivize", "utilize", "unleash", "optimize", "syndicate", "target", "visualize", "extend", "evolve", "revolutionize", "brand", "generate", "exploit", "benchmark", "cultivate", "redefine", "innovate", "deploy", "seize", "expedite"];
const BS_NOUN = ["synergies", "web-readiness", "paradigms", "markets", "partnerships", "infrastructures", "platforms", "initiatives", "channels", "eyeballs", "communities", "ROI", "solutions", "e-tailers", "e-services", "action-items", "portals", "niches", "technologies", "content", "supply-chains", "convergence", "relationships", "architectures", "interfaces", "e-markets", "e-commerce", "systems", "bandwidth", "models", "mindshare", "deliverables", "users", "schemas", "networks", "applications", "metrics", "functionalities", "experiences", "web services", "methodologies", "lifetime value"];
const CATCH_ADJ = ["Adaptive", "Advanced", "Assimilated", "Automated", "Balanced", "Business-focused", "Centralized", "Cloned", "Compatible", "Configurable", "Cross-group", "Customer-focused", "Customizable", "Decentralized", "Digitized", "Distributed", "Diverse", "Enhanced", "Enterprise-wide", "Ergonomic", "Exclusive", "Expanded", "Extended", "Focused", "Front-line", "Fundamental", "Future-proofed", "Horizontal", "Innovative", "Integrated", "Intuitive", "Managed", "Monitored", "Multi-layered", "Networked", "Optimized", "Organic", "Persistent", "Proactive", "Programmable", "Progressive", "Reactive", "Re-engineered", "Robust", "Seamless", "Secured", "Streamlined", "Synergistic", "Team-oriented", "Universal", "User-friendly", "Versatile", "Virtual", "Visionary"];
const CATCH_DESC = ["24 hour", "24/7", "3rd generation", "4th generation", "5th generation", "actuating", "analyzing", "asymmetric", "asynchronous", "background", "bi-directional", "bottom-line", "client-driven", "client-server", "coherent", "composite", "context-sensitive", "dedicated", "demand-driven", "didactic", "discrete", "dynamic", "empowering", "executive", "explicit", "fault-tolerant", "foreground", "global", "heuristic", "high-level", "holistic", "homogeneous", "hybrid", "incremental", "interactive", "local", "logistical", "maximized", "mission-critical", "mobile", "modular", "multimedia", "multi-tasking", "national", "neutral", "next generation", "non-volatile", "object-oriented", "optimal", "radical", "real-time", "regional", "responsive", "scalable", "secondary", "stable", "static", "systematic", "tangible", "tertiary", "transitional", "uniform", "value-added", "web-enabled", "well-modulated", "zero defect", "zero tolerance"];
const CATCH_NOUN = ["ability", "access", "adapter", "algorithm", "alliance", "analyzer", "application", "approach", "architecture", "archive", "array", "attitude", "benchmark", "capability", "capacity", "challenge", "circuit", "collaboration", "complexity", "concept", "contingency", "core", "customer loyalty", "database", "data-warehouse", "definition", "emulation", "encoding", "encryption", "extranet", "firmware", "flexibility", "focus group", "forecast", "frame", "framework", "function", "groupware", "hardware", "help-desk", "hierarchy", "hub", "implementation", "infrastructure", "initiative", "installation", "interface", "intranet", "knowledge base", "leverage", "matrix", "methodology", "middleware", "migration", "model", "moderator", "monitoring", "neural-net", "open system", "orchestration", "paradigm", "parallelism", "policy", "portal", "product", "productivity", "project", "projection", "protocol", "service-desk", "software", "solution", "standardization", "strategy", "structure", "success", "superstructure", "support", "synergy", "task-force", "throughput", "time-frame", "toolset", "website", "workforce"];
const DB_COLUMN = ["id", "title", "name", "email", "password", "token", "group", "category", "status", "comment", "createdAt", "updatedAt"];
const DB_TYPE = ["int", "varchar", "text", "date", "datetime", "tinyint", "time", "timestamp", "smallint", "mediumint", "bigint", "decimal", "float", "double", "real", "bit", "boolean", "serial", "blob", "binary", "enum", "set", "geometry", "point"];
const DB_COLLATION = ["utf8_unicode_ci", "utf8_general_ci", "utf8_bin", "ascii_bin", "ascii_general_ci", "cp1250_bin", "cp1250_general_ci", "utf8mb4_0900_ai_ci", "latin1_swedish_ci"];
const DB_ENGINE = ["InnoDB", "MyISAM", "MEMORY", "CSV", "BLACKHOLE", "ARCHIVE"];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DOMAIN_SUFFIX = ["com", "net", "org", "biz", "info", "io", "name", "co", "dev", "app"];
const FILE_TYPES = ["application", "audio", "font", "image", "message", "model", "multipart", "text", "video"];
const MIME: [string, string][] = [["application/json", "json"], ["application/xml", "xml"], ["application/pdf", "pdf"], ["application/zip", "zip"], ["application/octet-stream", "bin"], ["application/javascript", "js"], ["text/html", "html"], ["text/plain", "txt"], ["text/csv", "csv"], ["text/css", "css"], ["image/png", "png"], ["image/jpeg", "jpeg"], ["image/gif", "gif"], ["image/svg+xml", "svg"], ["image/webp", "webp"], ["audio/mpeg", "mp3"], ["audio/ogg", "ogg"], ["audio/wav", "wav"], ["video/mp4", "mp4"], ["video/mpeg", "m2v"], ["video/webm", "webm"], ["font/woff2", "woff2"]];
const COMMON_MIME = MIME.filter(([m]) => /^(application\/pdf|text\/plain|image\/(png|jpeg|gif)|audio\/(mpeg|wav)|video\/(mp4|mpeg))$/.test(m));
const DIRECTORIES = ["/usr/bin", "/usr/local/bin", "/etc", "/var/log", "/home/user", "/opt/app", "/tmp", "/srv/www", "/mnt/data", "/root", "/boot", "/lib", "/usr/share", "/var/lib"];
const PRODUCT_ADJ = ["Small", "Ergonomic", "Rustic", "Intelligent", "Gorgeous", "Incredible", "Fantastic", "Practical", "Sleek", "Awesome", "Generic", "Handcrafted", "Handmade", "Licensed", "Refined", "Unbranded", "Tasty"];
const PRODUCT_MATERIAL = ["Steel", "Wooden", "Concrete", "Plastic", "Cotton", "Granite", "Rubber", "Metal", "Soft", "Fresh", "Frozen"];
const PRODUCT = ["Chair", "Car", "Computer", "Keyboard", "Mouse", "Bike", "Ball", "Gloves", "Pants", "Shirt", "Table", "Shoes", "Hat", "Towels", "Soap", "Tuna", "Chicken", "Fish", "Cheese", "Bacon", "Pizza", "Salad", "Sausages", "Chips"];
const DEPARTMENT = ["Books", "Movies", "Music", "Games", "Electronics", "Computers", "Home", "Garden", "Tools", "Grocery", "Health", "Beauty", "Toys", "Kids", "Baby", "Clothing", "Shoes", "Jewelery", "Sports", "Outdoors", "Automotive", "Industrial"];
const NOUN = ["driver", "protocol", "bandwidth", "panel", "microchip", "program", "port", "card", "array", "interface", "system", "sensor", "firewall", "hard drive", "pixel", "alarm", "feed", "monitor", "application", "transmitter", "bus", "circuit", "capacitor", "matrix"];
const VERB = ["back up", "bypass", "hack", "override", "compress", "copy", "navigate", "index", "connect", "generate", "quantify", "calculate", "synthesize", "input", "transmit", "program", "reboot", "parse"];
const INGVERB = ["backing up", "bypassing", "hacking", "overriding", "compressing", "copying", "navigating", "indexing", "connecting", "generating", "quantifying", "calculating", "synthesizing", "transmitting", "programming", "parsing"];
const ADJECTIVE = ["auxiliary", "primary", "back-end", "digital", "open-source", "virtual", "cross-platform", "redundant", "online", "haptic", "multi-byte", "bluetooth", "wireless", "1080p", "neural", "optical", "solid state", "mobile"];
const PHRASES = [
  "If we {verb} the {noun}, we can get to the {abbr} {noun} through the {adj} {abbr} {noun}!",
  "We need to {verb} the {adj} {abbr} {noun}!",
  "Try to {verb} the {abbr} {noun}, maybe it will {verb} the {adj} {noun}!",
  "You can't {verb} the {noun} without {ingverb} the {adj} {abbr} {noun}!",
  "Use the {adj} {abbr} {noun}, then you can {verb} the {adj} {noun}!",
  "The {abbr} {noun} is down, {verb} the {adj} {noun} so we can {verb} the {abbr} {noun}!",
  "I'll {verb} the {adj} {abbr} {noun}, that should {verb} the {abbr} {noun}!",
];
const LOREM = ["lorem", "ipsum", "dolor", "sit", "amet", "consectetur", "adipiscing", "elit", "sed", "do", "eiusmod", "tempor", "incididunt", "ut", "labore", "et", "dolore", "magna", "aliqua", "enim", "ad", "minim", "veniam", "quis", "nostrud", "exercitation", "ullamco", "laboris", "nisi", "aliquip", "ex", "ea", "commodo", "consequat", "duis", "aute", "irure", "in", "reprehenderit", "voluptate", "velit", "esse", "cillum", "fugiat", "nulla", "pariatur", "excepteur", "sint", "occaecat", "cupidatat", "non", "proident", "sunt", "culpa", "qui", "officia", "deserunt", "mollit", "anim", "id", "est", "laborum", "accusamus", "aperiam", "eos", "quas", "molestiae", "voluptas", "nihil", "rerum", "facere", "quaerat", "saepe", "odit", "quia", "autem", "nobis", "doloribus", "ratione", "architecto"];
const CURRENCIES: [string, string, string][] = [["USD", "US Dollar", "$"], ["EUR", "Euro", "€"], ["GBP", "Pound Sterling", "£"], ["JPY", "Yen", "¥"], ["SGD", "Singapore Dollar", "$"], ["INR", "Indian Rupee", "₹"], ["AUD", "Australian Dollar", "$"], ["CAD", "Canadian Dollar", "$"], ["CHF", "Swiss Franc", "CHF"], ["CNY", "Yuan Renminbi", "¥"], ["KRW", "Won", "₩"], ["BRL", "Brazilian Real", "R$"], ["ZAR", "Rand", "R"], ["MXN", "Mexican Peso", "$"], ["SEK", "Swedish Krona", "kr"], ["NZD", "New Zealand Dollar", "$"], ["HKD", "Hong Kong Dollar", "$"], ["THB", "Baht", "฿"], ["CDF", "Congolese Franc", "FC"]];
const ACCOUNT_NAMES = ["Checking Account", "Savings Account", "Money Market Account", "Investment Account", "Home Loan Account", "Credit Card Account", "Auto Loan Account", "Personal Loan Account"];
const TRANSACTION_TYPES = ["deposit", "withdrawal", "payment", "invoice"];
const IMAGE_TOPICS: Record<string, string> = { Abstract: "abstract", Animals: "animals", Business: "business", Cats: "cats", City: "city", Food: "food", Nightlife: "nightlife", Fashion: "fashion", People: "people", Nature: "nature", Sports: "sports", Transport: "transport" };

const first = () => pick(FIRST);
const last = () => pick(LAST);
const word = () => pick([...NOUN, ...ADJECTIVE, ...PRODUCT, ...BS_NOUN]).split(/\s+/)[0].toLowerCase();
const domainWord = () => pick([first(), last(), pick(NOUN).replace(/\s+/g, "")]).toLowerCase();
const userName = () =>
  pick([
    () => `${first()}.${last()}`,
    () => `${first()}${int(1, 99)}`,
    () => `${first()}_${last()}${int(1, 99)}`,
    () => `${last()}.${first()}`,
  ])();
const fileExt = () => pick(MIME)[1];
const fileName = () => `${word()}_${word()}_${word()}.${fileExt()}`;
const commonFileName = () => `${word()}_${word()}.${pick(COMMON_MIME)[1]}`;
const loremWords = (n: number) => many(n, () => pick(LOREM));
const sentence = () => cap(loremWords(int(4, 10)).join(" ")) + ".";
const sentences = (n: number) => many(n, sentence).join(" ");
const paragraph = () => sentences(int(3, 5));
const phrase = () =>
  pick(PHRASES).replace(/\{(\w+)\}/g, (_, k) =>
    k === "verb" ? pick(VERB) : k === "noun" ? pick(NOUN) : k === "abbr" ? pick(ABBR) : k === "adj" ? pick(ADJECTIVE) : pick(INGVERB),
  );
const dateOffset = (minMs: number, maxMs: number) => new Date(Date.now() + int(minMs, maxMs)).toString();
const DAY = 86_400_000;
const image = (topic?: string) =>
  topic ? `https://loremflickr.com/640/480/${topic}?lock=${int(1, 9999)}` : `https://picsum.photos/640/480?random=${int(1, 9999)}`;

type Gen = { d: string; g: () => string };
const G: Record<string, Gen> = {
  // Common
  $guid: { d: "A v4 UUID", g: uuid },
  $timestamp: { d: "Current Unix time in seconds", g: () => Math.floor(Date.now() / 1000).toString() },
  $isoTimestamp: { d: "Current time, ISO-8601 (UTC)", g: () => new Date().toISOString() },
  $randomUUID: { d: "A random v4 UUID", g: uuid },
  // Text, numbers and colors
  $randomAlphaNumeric: { d: "One random letter or digit", g: () => fromChars(ALNUM, 1) },
  $randomBoolean: { d: '"true" or "false"', g: () => (Math.random() < 0.5 ? "true" : "false") },
  $randomInt: { d: "Integer 0–1000", g: () => int(0, 1000).toString() },
  $randomColor: { d: "A color name", g: () => pick(COLORS) },
  $randomHexColor: { d: "A hex color, e.g. #47594a", g: () => "#" + fromChars("0123456789abcdef", 6) },
  $randomAbbreviation: { d: "An IT abbreviation, e.g. SQL", g: () => pick(ABBR) },
  $randomHex: { d: "8 random hex characters", g: () => fromChars("0123456789abcdef", 8) },
  // Internet
  $randomIP: { d: "An IPv4 address", g: () => many(4, () => int(0, 255)).join(".") },
  $randomIPV6: { d: "An IPv6 address", g: () => many(8, () => fromChars("0123456789abcdef", 4)).join(":") },
  $randomMACAddress: { d: "A MAC address", g: () => many(6, () => fromChars("0123456789abcdef", 2)).join(":") },
  $randomPassword: { d: "A 15-character alphanumeric password", g: () => fromChars(ALNUM + UPPER, 15) },
  $randomLocale: { d: "A two-letter language code", g: () => pick(LOCALES) },
  $randomUserAgent: { d: "A browser user-agent string", g: () => pick(USER_AGENTS) },
  $randomProtocol: { d: '"http" or "https"', g: () => pick(["http", "https"]) },
  $randomSemver: { d: "A semantic version, e.g. 7.0.5", g: () => `${int(0, 9)}.${int(0, 9)}.${int(0, 9)}` },
  // Names
  $randomFirstName: { d: "A first name", g: first },
  $randomLastName: { d: "A last name", g: last },
  $randomFullName: { d: "A first and last name", g: () => `${first()} ${last()}` },
  $randomNamePrefix: { d: "A name prefix, e.g. Dr.", g: () => pick(PREFIX) },
  $randomNameSuffix: { d: "A name suffix, e.g. PhD", g: () => pick(SUFFIX) },
  // Profession
  $randomJobArea: { d: "A job area, e.g. Mobility", g: () => pick(JOB_AREA) },
  $randomJobDescriptor: { d: "A job descriptor, e.g. Senior", g: () => pick(JOB_DESCRIPTOR) },
  $randomJobTitle: { d: "A job title", g: () => `${pick(JOB_DESCRIPTOR)} ${pick(JOB_AREA)} ${pick(JOB_TYPE)}` },
  $randomJobType: { d: "A job type, e.g. Manager", g: () => pick(JOB_TYPE) },
  // Phone, address and location
  $randomPhoneNumber: { d: "A phone number, e.g. 700-008-5275", g: () => `${digits(3)}-${digits(3)}-${digits(4)}` },
  $randomPhoneNumberExt: { d: "A phone number with extension", g: () => `${digits(2)}-${digits(3)}-${digits(3)}-${digits(4)}` },
  $randomCity: { d: "A city", g: () => pick(CITIES) },
  $randomStreetName: { d: "A street name", g: () => `${pick(STREET_WORD)} ${pick(STREET_SUFFIX)}` },
  $randomStreetAddress: { d: "A street address", g: () => `${int(1, 9999)} ${pick(STREET_WORD)} ${pick(STREET_SUFFIX)}` },
  $randomCountry: { d: "A country", g: () => pick(COUNTRIES)[0] },
  $randomCountryCode: { d: "A two-letter country code", g: () => pick(COUNTRIES)[1] },
  $randomLatitude: { d: "A latitude", g: () => (Math.random() * 180 - 90).toFixed(4) },
  $randomLongitude: { d: "A longitude", g: () => (Math.random() * 360 - 180).toFixed(4) },
  // Images
  $randomAvatarImage: { d: "An avatar image URL", g: () => `https://i.pravatar.cc/300?img=${int(1, 70)}` },
  $randomImageUrl: { d: "An image URL", g: () => image() },
  ...Object.fromEntries(
    Object.entries(IMAGE_TOPICS).map(([k, topic]) => [`$random${k}Image`, { d: `A ${topic} image URL`, g: () => image(topic) }]),
  ),
  $randomImageDataUri: {
    d: "An image as a data URI",
    g: () => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="100%" height="100%" fill="#${fromChars("0123456789abcdef", 6)}"/><text x="50%" y="50%" font-size="20" text-anchor="middle" fill="#fff">640x480</text></svg>`;
      return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
    },
  },
  // Finance
  $randomBankAccount: { d: "An 8-digit bank account number", g: () => digits(8) },
  $randomBankAccountName: { d: "A bank account name", g: () => pick(ACCOUNT_NAMES) },
  $randomCreditCardMask: { d: "Last 4 digits of a card", g: () => digits(4) },
  $randomBankAccountBic: { d: "A BIC/SWIFT code", g: () => fromChars(UPPER, 4) + pick(COUNTRIES)[1] + fromChars(UPPER + "0123456789", 2) },
  $randomBankAccountIban: { d: "An IBAN", g: () => pick(COUNTRIES)[1] + digits(2) + fromChars(UPPER, 4) + digits(18) },
  $randomTransactionType: { d: "deposit, withdrawal, payment or invoice", g: () => pick(TRANSACTION_TYPES) },
  $randomCurrencyCode: { d: "A currency code, e.g. EUR", g: () => pick(CURRENCIES)[0] },
  $randomCurrencyName: { d: "A currency name", g: () => pick(CURRENCIES)[1] },
  $randomCurrencySymbol: { d: "A currency symbol", g: () => pick(CURRENCIES)[2] },
  $randomBitcoin: { d: "A bitcoin address", g: () => pick(["1", "3"]) + fromChars("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz", int(25, 33)) },
  // Business
  $randomCompanyName: {
    d: "A company name",
    g: () => pick([() => `${last()} ${pick(COMPANY_SUFFIX)}`, () => `${last()} - ${last()}`, () => `${last()}, ${last()} and ${last()}`])(),
  },
  $randomCompanySuffix: { d: "A company suffix, e.g. LLC", g: () => pick(COMPANY_SUFFIX) },
  $randomBs: { d: "A business phrase", g: () => `${pick(BS_BUZZ)} ${pick(BS_ADJ)} ${pick(BS_NOUN)}` },
  $randomBsAdjective: { d: "A business adjective", g: () => pick(BS_ADJ) },
  $randomBsBuzz: { d: "A business buzzword", g: () => pick(BS_BUZZ) },
  $randomBsNoun: { d: "A business noun", g: () => pick(BS_NOUN) },
  // Catchphrases
  $randomCatchPhrase: { d: "A catchphrase", g: () => `${pick(CATCH_ADJ)} ${pick(CATCH_DESC)} ${pick(CATCH_NOUN)}` },
  $randomCatchPhraseAdjective: { d: "A catchphrase adjective", g: () => pick(CATCH_ADJ) },
  $randomCatchPhraseDescriptor: { d: "A catchphrase descriptor", g: () => pick(CATCH_DESC) },
  $randomCatchPhraseNoun: { d: "A catchphrase noun", g: () => pick(CATCH_NOUN) },
  // Databases
  $randomDatabaseColumn: { d: "A database column name", g: () => pick(DB_COLUMN) },
  $randomDatabaseType: { d: "A database column type", g: () => pick(DB_TYPE) },
  $randomDatabaseCollation: { d: "A database collation", g: () => pick(DB_COLLATION) },
  $randomDatabaseEngine: { d: "A database engine", g: () => pick(DB_ENGINE) },
  // Dates
  $randomDateFuture: { d: "A date in the next year", g: () => dateOffset(DAY, 365 * DAY) },
  $randomDatePast: { d: "A date in the past year", g: () => dateOffset(-365 * DAY, -DAY) },
  $randomDateRecent: { d: "A date in the past day", g: () => dateOffset(-DAY, -60_000) },
  $randomWeekday: { d: "A weekday name", g: () => pick(WEEKDAYS) },
  $randomMonth: { d: "A month name", g: () => pick(MONTHS) },
  // Domains, emails and usernames
  $randomDomainName: { d: "A domain name", g: () => `${domainWord()}.${pick(DOMAIN_SUFFIX)}` },
  $randomDomainSuffix: { d: "A domain suffix, e.g. org", g: () => pick(DOMAIN_SUFFIX) },
  $randomDomainWord: { d: "A word for a domain", g: domainWord },
  $randomEmail: {
    d: "An email address (example.* domains, never a real mailbox)",
    g: () => `${userName()}@${pick(["example.com", "example.net", "example.org"])}`,
  },
  $randomExampleEmail: { d: "An email at example.com/.net/.org", g: () => `${userName()}@${pick(["example.com", "example.net", "example.org"])}` },
  $randomUserName: { d: "A username", g: userName },
  $randomUrl: { d: "A URL", g: () => `${pick(["http", "https"])}://${domainWord()}.${pick(DOMAIN_SUFFIX)}` },
  // Files and directories
  $randomFileName: { d: "A file name with extension", g: fileName },
  $randomFileType: { d: "A file type, e.g. video", g: () => pick(FILE_TYPES) },
  $randomFileExt: { d: "A file extension", g: fileExt },
  $randomCommonFileName: { d: "A common file name", g: commonFileName },
  $randomCommonFileType: { d: "A common file type", g: () => pick(COMMON_MIME)[0].split("/")[0] },
  $randomCommonFileExt: { d: "A common file extension", g: () => pick(COMMON_MIME)[1] },
  $randomFilePath: { d: "A file path", g: () => `${pick(DIRECTORIES)}/${fileName()}` },
  $randomDirectoryPath: { d: "A directory path", g: () => pick(DIRECTORIES) },
  $randomMimeType: { d: "A MIME type", g: () => pick(MIME)[0] },
  // Stores
  $randomPrice: { d: "A price, e.g. 531.55", g: () => (Math.random() * 999 + 1).toFixed(2) },
  $randomProduct: { d: "A product, e.g. Towels", g: () => pick(PRODUCT) },
  $randomProductAdjective: { d: "A product adjective", g: () => pick(PRODUCT_ADJ) },
  $randomProductMaterial: { d: "A product material", g: () => pick(PRODUCT_MATERIAL) },
  $randomProductName: { d: "A product name", g: () => `${pick(PRODUCT_ADJ)} ${pick(PRODUCT_MATERIAL)} ${pick(PRODUCT)}` },
  $randomDepartment: { d: "A store department", g: () => pick(DEPARTMENT) },
  // Grammar
  $randomNoun: { d: "A noun", g: () => pick(NOUN) },
  $randomVerb: { d: "A verb", g: () => pick(VERB) },
  $randomIngverb: { d: "A verb ending in -ing", g: () => pick(INGVERB) },
  $randomAdjective: { d: "An adjective", g: () => pick(ADJECTIVE) },
  $randomWord: { d: "A word", g: word },
  $randomWords: { d: "A few words", g: () => many(int(2, 4), word).join(" ") },
  $randomPhrase: { d: "A phrase", g: phrase },
  // Lorem ipsum
  $randomLoremWord: { d: "A lorem ipsum word", g: () => pick(LOREM) },
  $randomLoremWords: { d: "Three lorem ipsum words", g: () => loremWords(3).join(" ") },
  $randomLoremSentence: { d: "A lorem ipsum sentence", g: sentence },
  $randomLoremSentences: { d: "2–6 lorem ipsum sentences", g: () => sentences(int(2, 6)) },
  $randomLoremParagraph: { d: "A lorem ipsum paragraph", g: paragraph },
  $randomLoremParagraphs: { d: "Three lorem ipsum paragraphs", g: () => many(3, paragraph).join("\n") },
  $randomLoremText: { d: "Lorem ipsum text", g: () => pick([sentence, paragraph])() },
  $randomLoremSlug: { d: "A lorem ipsum slug, e.g. eos-aperiam-accusamus", g: () => loremWords(3).join("-") },
  $randomLoremLines: { d: "1–5 lines of lorem ipsum", g: () => many(int(1, 5), sentence).join("\n") },
};

/** Catalogue of supported dynamic variables (for docs / autocomplete). */
export const DYNAMIC_VARS: { name: string; description: string }[] = Object.entries(G).map(([name, v]) => ({
  name,
  description: v.d,
}));

export function generateDynamicValue(name: string): string | null {
  const gen = Object.prototype.hasOwnProperty.call(G, name) ? G[name] : undefined;
  return gen ? gen.g() : null;
}

const DYNAMIC_RE = /\{\{(\$[a-zA-Z0-9_]+)\}\}/g;

/**
 * Scan a request for `{{$dynamic}}` tokens and return a copy of `variables`
 * augmented with a freshly-generated value per distinct token. Existing (user)
 * variables of the same name are never overwritten.
 */
export function injectDynamicVars(
  request: unknown,
  variables?: Record<string, string>,
): Record<string, string> {
  const out = { ...(variables ?? {}) };
  let json: string;
  try {
    json = JSON.stringify(request);
  } catch {
    return out;
  }
  DYNAMIC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DYNAMIC_RE.exec(json)) !== null) {
    const name = m[1];
    if (name in out) continue;
    const value = generateDynamicValue(name);
    if (value != null) out[name] = value;
  }
  return out;
}
