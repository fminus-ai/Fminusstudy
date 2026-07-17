"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import * as XLSX from "xlsx";
import * as mammothNS from "mammoth";

// Where AI requests go. In the Next.js app this should point at a backend proxy
// route (e.g. /api/ai) that holds the Anthropic API key server-side.
// NEVER put an Anthropic API key in front-end code.
const AI_ENDPOINT = "/api/ai";

// ============================================================
// SOUND ENGINE
// ============================================================
const playSound = (type) => {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    // Paper page-turn: a short burst of filtered noise that sweeps up, like turning a book page.
    if (type === "flip" || type === "pageturn") {
      const dur = 0.3;
      const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        const p = i / data.length;
        const env = Math.pow(1 - p, 1.4) * (0.55 + 0.45 * Math.sin(p * Math.PI * 7)); // two little swishes
        data[i] = (Math.random() * 2 - 1) * env;
      }
      const src = ctx.createBufferSource(); src.buffer = buffer;
      const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.Q.value = 0.8;
      bp.frequency.setValueAtTime(1600, now); bp.frequency.linearRampToValueAtTime(4200, now + dur);
      const g = ctx.createGain(); g.gain.setValueAtTime(0.22, now); g.gain.exponentialRampToValueAtTime(0.001, now + dur);
      src.connect(bp); bp.connect(g); g.connect(ctx.destination);
      src.start(now); src.stop(now + dur);
      setTimeout(() => { try { ctx.close(); } catch (e) {} }, 1200);
      return;
    }
    // Each sound is a short sequence of notes: f=freq, t=start offset, d=duration, w=waveform, v=volume
    const S = {
      click:    [{ f: 660, t: 0, d: 0.06, w: "sine", v: 0.12 }],
      nav:      [{ f: 480, t: 0, d: 0.05, w: "triangle", v: 0.10 }, { f: 760, t: 0.05, d: 0.06, w: "triangle", v: 0.09 }],
      tab:      [{ f: 620, t: 0, d: 0.04, w: "square", v: 0.07 }],
      flip:     [{ f: 920, t: 0, d: 0.05, w: "sine", v: 0.10 }, { f: 500, t: 0.045, d: 0.08, w: "sine", v: 0.12 }],
      correct:  [{ f: 659, t: 0, d: 0.10, w: "sine", v: 0.20 }, { f: 988, t: 0.09, d: 0.16, w: "sine", v: 0.20 }],
      wrong:    [{ f: 300, t: 0, d: 0.12, w: "triangle", v: 0.16 }, { f: 196, t: 0.10, d: 0.18, w: "triangle", v: 0.16 }],
      achieve:  [{ f: 523, t: 0, d: 0.10, w: "sine", v: 0.22 }, { f: 659, t: 0.09, d: 0.10, w: "sine", v: 0.22 }, { f: 784, t: 0.18, d: 0.10, w: "sine", v: 0.22 }, { f: 1047, t: 0.27, d: 0.26, w: "sine", v: 0.24 }],
      levelup:  [{ f: 523, t: 0, d: 0.10, w: "square", v: 0.14 }, { f: 784, t: 0.10, d: 0.10, w: "square", v: 0.14 }, { f: 1047, t: 0.20, d: 0.10, w: "square", v: 0.14 }, { f: 1319, t: 0.30, d: 0.30, w: "sine", v: 0.20 }],
      send:     [{ f: 680, t: 0, d: 0.05, w: "sine", v: 0.10 }, { f: 1080, t: 0.05, d: 0.09, w: "sine", v: 0.12 }],
      receive:  [{ f: 900, t: 0, d: 0.06, w: "sine", v: 0.10 }, { f: 620, t: 0.06, d: 0.09, w: "sine", v: 0.10 }],
      save:     [{ f: 880, t: 0, d: 0.08, w: "sine", v: 0.14 }, { f: 1175, t: 0.07, d: 0.12, w: "sine", v: 0.13 }],
      add:      [{ f: 500, t: 0, d: 0.06, w: "triangle", v: 0.12 }, { f: 700, t: 0.05, d: 0.06, w: "triangle", v: 0.12 }, { f: 950, t: 0.10, d: 0.09, w: "triangle", v: 0.12 }],
      trash:    [{ f: 420, t: 0, d: 0.05, w: "square", v: 0.10 }, { f: 180, t: 0.05, d: 0.11, w: "square", v: 0.12 }],
      complete: [{ f: 659, t: 0, d: 0.12, w: "sine", v: 0.20 }, { f: 880, t: 0.11, d: 0.12, w: "sine", v: 0.20 }, { f: 1175, t: 0.22, d: 0.30, w: "sine", v: 0.22 }],
      chime:    [{ f: 1047, t: 0, d: 0.14, w: "sine", v: 0.16 }, { f: 1568, t: 0.12, d: 0.24, w: "sine", v: 0.16 }],
      toggle:   [{ f: 560, t: 0, d: 0.05, w: "square", v: 0.09 }, { f: 840, t: 0.05, d: 0.05, w: "square", v: 0.08 }],
      start:    [{ f: 392, t: 0, d: 0.08, w: "triangle", v: 0.16 }, { f: 587, t: 0.08, d: 0.10, w: "triangle", v: 0.16 }, { f: 784, t: 0.18, d: 0.14, w: "sine", v: 0.18 }],
    };
    const seq = S[type] || S.click;
    seq.forEach(n => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type = n.w;
      o.frequency.setValueAtTime(n.f, now + n.t);
      g.gain.setValueAtTime(0.0001, now + n.t);
      g.gain.exponentialRampToValueAtTime(n.v, now + n.t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + n.t + n.d);
      o.start(now + n.t);
      o.stop(now + n.t + n.d + 0.03);
    });
    setTimeout(() => { try { ctx.close(); } catch (e) {} }, 1500);
  } catch (e) {}
};

// ============================================================
// AI HELPER
// ============================================================
async function callAI(systemPrompt, userMessage, maxTokens = 1000) {
  const resp = await fetch(AI_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    }),
  });
  const data = await resp.json();
  return data.content?.[0]?.text || "";
}

// ============================================================
// INITIAL DATA
// ============================================================
const INITIAL_SETS = [
  {
    id: "s1", title: "Biology 101", subject: "Science", folder: "Biology",
    color: "#4ade80", cards: [
      { id: "c1", term: "Mitochondria", def: "Powerhouse of the cell; produces ATP via cellular respiration", confidence: 0 },
      { id: "c2", term: "Photosynthesis", def: "Process by which plants convert sunlight, CO2, and water into glucose and oxygen", confidence: 2 },
      { id: "c3", term: "DNA", def: "Deoxyribonucleic acid; double helix molecule that stores genetic information in the nucleus", confidence: 1 },
      { id: "c4", term: "Cell Membrane", def: "Selectively permeable phospholipid bilayer that controls what enters and exits the cell", confidence: 0 },
      { id: "c5", term: "Homeostasis", def: "The ability of an organism to maintain a stable internal environment despite external changes", confidence: 1 },
    ]
  },
  {
    id: "s2", title: "Algebra 1 Essentials", subject: "Math", folder: "Algebra 1",
    color: "#60a5fa", cards: [
      { id: "c6", term: "Slope Formula", def: "m = (y2 - y1) / (x2 - x1); calculates the steepness and direction of a line between two points", confidence: 2 },
      { id: "c7", term: "Quadratic Formula", def: "x = (-b +/- sqrt(b^2 - 4ac)) / 2a; solves any quadratic equation in the form ax^2 + bx + c = 0", confidence: 0 },
      { id: "c8", term: "Distributive Property", def: "a(b + c) = ab + ac; multiplying a factor across terms inside parentheses", confidence: 2 },
      { id: "c9", term: "System of Equations", def: "Two or more equations sharing the same variables; solved using substitution or elimination to find the intersection point", confidence: 1 },
    ]
  },
  {
    id: "s3", title: "World History", subject: "Social Studies", folder: "World History",
    color: "#f97316", cards: [
      { id: "c10", term: "French Revolution", def: "1789-1799: The overthrow of the French monarchy caused by inequality and debt; led to the rise of Napoleon Bonaparte", confidence: 1 },
      { id: "c11", term: "Industrial Revolution", def: "Late 1700s to 1800s: Shift from hand production to factory manufacturing, powered by steam engines; transformed society from agrarian to industrial", confidence: 2 },
      { id: "c12", term: "Cold War", def: "1947-1991: Ideological conflict between the USA (capitalism/democracy) and the USSR (communism); fought through proxy wars and the nuclear arms race, not direct combat", confidence: 0 },
    ]
  },
];

const PREMADE_LIBRARY = {
  Math: {
    "Algebra 1": [
      { term: "Linear Equation", def: "An equation whose graph is a straight line; written in the form ax + b = c where a, b, c are constants" },
      { term: "FOIL Method", def: "A technique for multiplying two binomials: First, Outer, Inner, Last — for example (a+b)(c+d) = ac + ad + bc + bd" },
      { term: "Slope-Intercept Form", def: "y = mx + b, where m is the slope and b is the y-intercept (where the line crosses the y-axis)" },
      { term: "Slope", def: "The steepness of a line, calculated as rise over run — the change in y divided by the change in x between two points" },
      { term: "Quadratic Equation", def: "A second-degree equation in the form ax^2 + bx + c = 0, whose graph is a parabola" },
      { term: "System of Equations", def: "Two or more equations solved together; the solution is the point where their graphs intersect" },
      { term: "Inequality", def: "A statement that two values are not equal, using symbols like <, >, ≤, or ≥ instead of an equals sign" },
      { term: "Absolute Value", def: "The distance of a number from zero on the number line; always non-negative, written |x|" },
      { term: "Distributive Property", def: "a(b + c) = ab + ac; multiply the outside term by each term inside the parentheses" },
      { term: "Exponent (Power)", def: "Shows repeated multiplication; in x^3 the base x is multiplied by itself 3 times" },
    ],
    "Algebra 2": [
      { term: "Logarithm", def: "The inverse of an exponent; log base b of x equals y means b raised to the y equals x" },
      { term: "Complex Number", def: "A number in the form a + bi, where a is the real part, b is the imaginary part, and i is √-1" },
      { term: "Polynomial", def: "An expression with terms of the form a·x^n added together, where the exponents are non-negative integers" },
      { term: "Quadratic Formula", def: "x = (-b ± √(b^2 - 4ac)) / 2a; solves any quadratic equation ax^2 + bx + c = 0" },
      { term: "Discriminant", def: "The part b^2 - 4ac of the quadratic formula; its sign tells how many real solutions an equation has" },
      { term: "Exponential Function", def: "A function of the form f(x) = a·b^x where the variable is in the exponent; models growth or decay" },
      { term: "Rational Expression", def: "A fraction whose numerator and denominator are both polynomials" },
      { term: "Function Composition", def: "Applying one function to the result of another, written (f ∘ g)(x) = f(g(x))" },
      { term: "Domain and Range", def: "The domain is the set of allowed inputs (x-values); the range is the set of possible outputs (y-values)" },
      { term: "Factoring", def: "Rewriting an expression as a product of simpler factors, such as x^2 - 9 = (x + 3)(x - 3)" },
    ],
    "Geometry": [
      { term: "Pythagorean Theorem", def: "In a right triangle, a^2 + b^2 = c^2, where c is the hypotenuse (the side opposite the right angle)" },
      { term: "Area of a Circle", def: "A = πr^2, where r is the radius; the space enclosed within a circle" },
      { term: "Circumference", def: "The distance around a circle; C = 2πr or C = πd, where d is the diameter" },
      { term: "Congruent Triangles", def: "Triangles identical in shape and size; proven by SSS, SAS, ASA, AAS, or HL" },
      { term: "Similar Triangles", def: "Triangles with the same shape but not necessarily the same size; matching angles are equal and sides are proportional" },
      { term: "Area of a Triangle", def: "A = ½ · base · height; half the product of the base and the perpendicular height" },
      { term: "Perimeter", def: "The total distance around the outside of a two-dimensional shape, found by adding all side lengths" },
      { term: "Volume of a Cylinder", def: "V = πr^2·h; the base area times the height" },
      { term: "Complementary Angles", def: "Two angles whose measures add up to 90°" },
      { term: "Supplementary Angles", def: "Two angles whose measures add up to 180°" },
    ],
    "Statistics": [
      { term: "Mean", def: "The average of a data set; add all values together and divide by how many there are" },
      { term: "Median", def: "The middle value when the data is ordered; with two middle values, take their average" },
      { term: "Mode", def: "The value that appears most often in a data set; a set can have more than one mode or none" },
      { term: "Range", def: "The difference between the largest and smallest values in a data set" },
      { term: "Standard Deviation", def: "A measure of how spread out values are from the mean; low means clustered, high means spread out" },
      { term: "Probability", def: "A number from 0 to 1 describing how likely an event is; favorable outcomes divided by total outcomes" },
      { term: "Outlier", def: "A data point that is much higher or lower than the rest, which can skew the mean" },
      { term: "Normal Distribution", def: "A symmetric, bell-shaped curve where most values cluster near the mean" },
      { term: "Correlation", def: "A measure of how strongly two variables move together; positive, negative, or none" },
      { term: "Sample vs Population", def: "A population is the whole group studied; a sample is a smaller subset used to make estimates about it" },
    ],
    "Pre-Calculus": [
      { term: "Function", def: "A relation that assigns exactly one output to each input; often written f(x)" },
      { term: "Unit Circle", def: "A circle of radius 1 centered at the origin, used to define sine, cosine, and tangent for any angle" },
      { term: "Asymptote", def: "A line a curve approaches but never touches as it heads toward infinity" },
      { term: "Radian", def: "An angle measure based on the radius; 2π radians equal 360°" },
      { term: "Sine", def: "In a right triangle, the ratio of the opposite side to the hypotenuse (SOH)" },
      { term: "Cosine", def: "In a right triangle, the ratio of the adjacent side to the hypotenuse (CAH)" },
      { term: "Tangent", def: "In a right triangle, the ratio of the opposite side to the adjacent side (TOA)" },
      { term: "Inverse Function", def: "A function that undoes another; if f(a) = b, then f-inverse(b) = a" },
      { term: "Limit", def: "The value a function approaches as its input gets closer and closer to some number" },
      { term: "Vector", def: "A quantity with both magnitude and direction, often drawn as an arrow" },
    ],
  },
  Science: {
    "Physics": [
      { term: "Newton's 1st Law", def: "An object stays at rest or in motion unless acted on by an outside force (the law of inertia)" },
      { term: "Newton's 2nd Law", def: "Force equals mass times acceleration (F = ma); more force on the same mass means greater acceleration" },
      { term: "Newton's 3rd Law", def: "For every action there is an equal and opposite reaction" },
      { term: "Kinetic Energy", def: "The energy of a moving object; KE = ½·m·v^2; grows with the square of speed" },
      { term: "Potential Energy", def: "Stored energy due to position or state; gravitational PE = m·g·h" },
      { term: "Velocity", def: "Speed in a specific direction; a vector quantity measured in meters per second" },
      { term: "Acceleration", def: "The rate at which velocity changes over time, measured in m/s^2" },
      { term: "Momentum", def: "Mass in motion; p = m·v; conserved in collisions when no outside force acts" },
      { term: "Ohm's Law", def: "Voltage equals current times resistance (V = IR) in an electrical circuit" },
      { term: "Gravity", def: "The attractive force between masses; near Earth's surface it accelerates objects at about 9.8 m/s^2" },
    ],
    "Chemistry": [
      { term: "Atom", def: "The smallest unit of an element; a nucleus of protons and neutrons surrounded by electrons" },
      { term: "Periodic Table", def: "An arrangement of all known elements by increasing atomic number and shared chemical properties" },
      { term: "Isotope", def: "Atoms of the same element with the same protons but a different number of neutrons" },
      { term: "Covalent Bond", def: "A bond formed when two atoms share one or more pairs of electrons" },
      { term: "Ionic Bond", def: "A bond formed when one atom transfers electrons to another, creating oppositely charged ions that attract" },
      { term: "Mole", def: "A counting unit for particles; one mole is about 6.02 × 10^23 particles (Avogadro's number)" },
      { term: "Molarity", def: "A measure of concentration; M = moles of solute divided by liters of solution" },
      { term: "pH", def: "A 0–14 scale of acidity; below 7 is acidic, 7 is neutral, above 7 is basic" },
      { term: "Chemical Reaction", def: "A process in which substances (reactants) are rearranged into new substances (products)" },
      { term: "Catalyst", def: "A substance that speeds up a reaction without being used up in it" },
    ],
    "Biology": [
      { term: "Cell", def: "The basic structural and functional unit of all living things" },
      { term: "Nucleus", def: "The organelle in eukaryotic cells that houses DNA and controls the cell's activities" },
      { term: "DNA", def: "The molecule that carries genetic instructions; a double helix of paired bases (A-T, C-G)" },
      { term: "Natural Selection", def: "Organisms with traits better suited to their environment survive and reproduce more, passing those traits on" },
      { term: "Mitosis", def: "Cell division that produces two identical daughter cells, used for growth and repair" },
      { term: "Photosynthesis", def: "How plants convert sunlight, water, and carbon dioxide into glucose and oxygen" },
      { term: "Enzyme", def: "A protein catalyst that speeds up chemical reactions in living organisms without being consumed" },
      { term: "Osmosis", def: "The movement of water across a membrane from low to high solute concentration" },
      { term: "Ecosystem", def: "A community of living organisms interacting with each other and their physical environment" },
      { term: "Homeostasis", def: "An organism's ability to keep a stable internal environment despite outside changes" },
    ],
    "Astronomy": [
      { term: "Light-Year", def: "The distance light travels in one year, about 9.46 trillion km; used to measure distances between stars" },
      { term: "Solar System", def: "The Sun and everything bound to it by gravity: eight planets, moons, dwarf planets, asteroids, and comets" },
      { term: "Star", def: "A giant ball of hot gas that produces light and heat through nuclear fusion in its core" },
      { term: "Galaxy", def: "A huge system of stars, gas, and dust held together by gravity; the Milky Way is ours" },
      { term: "Black Hole", def: "A region of space where gravity is so strong that not even light can escape" },
      { term: "Supernova", def: "The explosion of a dying massive star, briefly outshining a whole galaxy and scattering elements" },
      { term: "Nebula", def: "A cloud of gas and dust in space, often a birthplace where new stars form" },
      { term: "Comet", def: "An icy body that releases gas and dust, forming a glowing tail when it nears the Sun" },
      { term: "Orbit", def: "The curved path an object takes around a star, planet, or moon due to gravity" },
      { term: "Eclipse", def: "When one celestial body passes into the shadow of another, as in a solar or lunar eclipse" },
    ],
  },
  "Reading & Writing": {
    "Grammar": [
      { term: "Clause", def: "A group of words with a subject and a verb; independent clauses stand alone, dependent clauses cannot" },
      { term: "Thesis Statement", def: "A sentence, usually ending the introduction, that states an essay's main argument" },
      { term: "Active Voice", def: "The subject performs the action — 'The dog chased the ball'" },
      { term: "Passive Voice", def: "The subject receives the action — 'The ball was chased by the dog'" },
      { term: "Noun", def: "A word naming a person, place, thing, or idea" },
      { term: "Verb", def: "A word expressing an action, occurrence, or state of being" },
      { term: "Adjective", def: "A word that describes or modifies a noun, such as 'bright' or 'tall'" },
      { term: "Adverb", def: "A word that modifies a verb, adjective, or another adverb, often ending in -ly" },
      { term: "Preposition", def: "A word showing the relationship of a noun to another word, such as 'in', 'on', or 'under'" },
      { term: "Subject-Verb Agreement", def: "The rule that a verb must match its subject in number — singular with singular, plural with plural" },
    ],
    "Literary Devices": [
      { term: "Metaphor", def: "A direct comparison between two unlike things without 'like' or 'as' — 'Life is a journey'" },
      { term: "Simile", def: "A comparison using 'like' or 'as' — 'brave as a lion'" },
      { term: "Alliteration", def: "Repetition of the same beginning consonant sound in nearby words — 'Peter Piper picked'" },
      { term: "Personification", def: "Giving human traits to non-human things — 'the wind whispered'" },
      { term: "Hyperbole", def: "Deliberate exaggeration for effect — 'I've told you a million times'" },
      { term: "Foreshadowing", def: "Hints early in a story about events to come, building suspense" },
      { term: "Irony", def: "A contrast between what is expected and what actually happens or is meant" },
      { term: "Symbolism", def: "Using an object or image to represent a larger idea — a dove for peace" },
      { term: "Imagery", def: "Descriptive language that appeals to the senses to create a vivid picture" },
      { term: "Onomatopoeia", def: "A word that imitates the sound it describes — 'buzz', 'sizzle', 'bang'" },
    ],
  },
  "Social Studies": {
    "US History": [
      { term: "Declaration of Independence", def: "1776 document by Thomas Jefferson declaring the 13 colonies free from British rule" },
      { term: "Constitution", def: "The 1787 document that sets up the US government and its framework of laws" },
      { term: "Bill of Rights", def: "The first 10 amendments to the Constitution, guaranteeing individual freedoms like speech and religion" },
      { term: "Revolutionary War", def: "1775–1783 war in which the American colonies won independence from Britain" },
      { term: "Louisiana Purchase", def: "1803 deal in which the US bought a huge territory from France, doubling its size" },
      { term: "Civil War", def: "1861–1865 war between the Union (North) and Confederacy (South) over slavery and states' rights" },
      { term: "Emancipation Proclamation", def: "Lincoln's 1863 order declaring enslaved people in Confederate states to be free" },
      { term: "Great Depression", def: "A severe worldwide economic downturn in the 1930s that began with the 1929 stock market crash" },
      { term: "New Deal", def: "FDR's 1933–1939 programs providing relief, recovery, and reform during the Great Depression" },
      { term: "Civil Rights Movement", def: "The 1950s–60s struggle to end racial segregation and secure equal rights for Black Americans" },
    ],
    "World History": [
      { term: "Roman Empire", def: "A powerful ancient civilization centered on Rome that dominated the Mediterranean for centuries" },
      { term: "Feudalism", def: "A medieval system where lords granted land to vassals in exchange for military service and loyalty" },
      { term: "Renaissance", def: "A 14th–17th century European revival of art, science, and classical learning" },
      { term: "Enlightenment", def: "An 18th-century movement emphasizing reason, science, and individual rights" },
      { term: "French Revolution", def: "A 1789–1799 uprising that overthrew the French monarchy in the name of liberty and equality" },
      { term: "Industrial Revolution", def: "The 18th–19th century shift to machine manufacturing, factories, and rapid urban growth" },
      { term: "Colonialism", def: "One nation taking political and economic control over another territory, often exploiting its resources" },
      { term: "World War I", def: "1914–1918 global conflict sparked by the assassination of Archduke Franz Ferdinand; known for trench warfare" },
      { term: "World War II", def: "1939–1945 global war between the Allied and Axis powers; the deadliest conflict in history" },
      { term: "Cold War", def: "Decades-long tension after WWII between the US and Soviet Union, without direct large-scale fighting" },
    ],
  },
  "Health & Fitness": {
    "Human Body": [
      { term: "Cardiovascular System", def: "The heart, blood vessels, and blood; circulates oxygen and nutrients and removes waste" },
      { term: "Respiratory System", def: "The lungs and airways; brings in oxygen and removes carbon dioxide through breathing" },
      { term: "Digestive System", def: "Organs that break down food into nutrients the body can absorb and use for energy" },
      { term: "Nervous System", def: "The brain, spinal cord, and nerves; sends signals that control the body and process the senses" },
      { term: "Neurons", def: "Nerve cells that transmit electrical and chemical signals; made of dendrites, a cell body, and an axon" },
      { term: "Skeletal System", def: "The framework of bones that supports the body, protects organs, and allows movement" },
      { term: "Muscular System", def: "The muscles that produce movement, maintain posture, and generate heat" },
      { term: "Immune System", def: "The body's defense network that fights off germs and infections" },
      { term: "Metabolism", def: "All the chemical processes that convert food into energy; includes breaking down and building up molecules" },
      { term: "Homeostasis", def: "The body's ability to keep stable internal conditions like temperature and blood sugar" },
    ],
    "Fitness": [
      { term: "Aerobic Exercise", def: "Sustained activity that raises heart rate using oxygen — running, cycling, swimming" },
      { term: "Anaerobic Exercise", def: "Short, high-intensity activity that builds strength using stored energy — weight lifting, sprinting" },
      { term: "Strength Training", def: "Exercise using resistance to build muscle strength and endurance" },
      { term: "Flexibility", def: "The range of motion of a joint; improved by stretching and mobility work" },
      { term: "Endurance", def: "The ability to sustain physical activity over a long period without tiring" },
      { term: "Resting Heart Rate", def: "The number of heartbeats per minute at rest; lower generally indicates better fitness" },
      { term: "Warm-Up", def: "Light activity before exercise that prepares muscles and reduces injury risk" },
      { term: "BMI", def: "Body Mass Index; weight in kg divided by height in meters squared; a rough weight-category screen" },
      { term: "Cardio", def: "Exercise focused on the heart and lungs to improve cardiovascular fitness" },
      { term: "Recovery", def: "Rest and repair time after exercise that lets muscles rebuild and grow stronger" },
    ],
    "Nutrition": [
      { term: "Macronutrients", def: "Nutrients needed in large amounts for energy: carbohydrates, proteins, and fats" },
      { term: "Carbohydrates", def: "The body's main energy source, found in grains, fruits, and vegetables" },
      { term: "Protein", def: "A macronutrient that builds and repairs tissue; found in meat, beans, eggs, and dairy" },
      { term: "Fats", def: "A concentrated energy source that helps absorb certain vitamins; healthiest as unsaturated fats" },
      { term: "Fiber", def: "Indigestible plant material that aids digestion and helps you feel full" },
      { term: "Vitamins", def: "Micronutrients the body needs in small amounts for normal function, like vitamins A, C, and D" },
      { term: "Minerals", def: "Inorganic nutrients like calcium and iron needed for bones, blood, and other functions" },
      { term: "Calorie", def: "A unit of energy that food provides to the body" },
      { term: "Vitamin C", def: "A nutrient in citrus fruits that supports the immune system and iron absorption" },
      { term: "Hydration", def: "Maintaining enough water in the body for temperature control, joints, and nutrient transport" },
    ],
  },
  "Computer Science": {
    "Coding Basics": [
      { term: "Variable", def: "A named container that stores a value, which can change as a program runs" },
      { term: "Function", def: "A reusable, named block of code that performs a task and can take inputs and return a result" },
      { term: "Loop", def: "A structure that repeats code until a condition is met; common types are for and while loops" },
      { term: "Conditional", def: "An if/else statement that runs different code depending on whether a condition is true" },
      { term: "Boolean", def: "A data type with only two values, true or false, used for logic" },
      { term: "Array", def: "An ordered list that stores multiple values under a single variable name" },
      { term: "String", def: "A data type representing text, a sequence of characters" },
      { term: "Integer", def: "A data type for whole numbers, positive or negative, without decimals" },
      { term: "Syntax", def: "The set of rules that defines how valid code must be written in a language" },
      { term: "Debugging", def: "The process of finding and fixing errors (bugs) in a program" },
    ],
    "The Internet": [
      { term: "IP Address", def: "A unique numeric label for each device on a network so data reaches the right place" },
      { term: "URL", def: "The web address that identifies a page, like https://example.com" },
      { term: "HTML", def: "HyperText Markup Language; the code that structures the content of web pages" },
      { term: "Browser", def: "Software like Chrome or Safari that requests and displays web pages" },
      { term: "Server", def: "A computer that stores websites or data and sends it to clients that request it" },
      { term: "HTTP", def: "The protocol browsers and servers use to exchange web pages; HTTPS is its secure version" },
      { term: "DNS", def: "The Domain Name System; translates website names into IP addresses" },
      { term: "Encryption", def: "Scrambling data so only authorized parties can read it, protecting privacy online" },
      { term: "Wi-Fi", def: "A technology that connects devices to a network wirelessly using radio waves" },
      { term: "Algorithm", def: "A step-by-step set of instructions for solving a problem or completing a task" },
    ],
  },
  "General Knowledge": {
    "Quick Facts (True/False)": [
      { type: "tf", term: "The Great Wall of China is visible from space with the naked eye.", def: "False", note: "It is far too narrow to see unaided from orbit — a popular myth." },
      { type: "tf", term: "Lightning never strikes the same place twice.", def: "False", note: "Tall structures like the Empire State Building are struck many times a year." },
      { type: "tf", term: "Honey never spoils if stored properly.", def: "True", note: "Its low moisture and acidity keep bacteria from growing; edible honey has been found in ancient tombs." },
      { type: "tf", term: "Humans only use 10% of their brains.", def: "False", note: "Brain scans show nearly all of the brain is active over a day." },
      { type: "tf", term: "Water conducts electricity even when it is perfectly pure.", def: "False", note: "Pure water is a poor conductor; dissolved minerals are what carry the current." },
      { type: "tf", term: "Bats are blind.", def: "False", note: "Bats can see; many also use echolocation to navigate in the dark." },
      { type: "tf", term: "Goldfish have a memory of only a few seconds.", def: "False", note: "Studies show they can remember things for months." },
      { type: "tf", term: "A day on Venus is longer than its year.", def: "True", note: "Venus rotates so slowly that one spin takes longer than one orbit of the Sun." },
      { type: "tf", term: "Sound travels faster in water than in air.", def: "True", note: "Water is denser, so sound moves through it about four times faster." },
      { type: "tf", term: "Sharks are mammals.", def: "False", note: "Sharks are fish; they breathe with gills and are not warm-blooded like mammals." },
    ],
    "World Trivia": [
      { type: "q", term: "What is the largest planet in our solar system?", def: "Jupiter", note: "It is so big that all other planets could fit inside it." },
      { type: "q", term: "Which ocean is the deepest?", def: "The Pacific Ocean", note: "Its Mariana Trench reaches about 11,000 meters deep." },
      { type: "q", term: "How many continents are there on Earth?", def: "Seven", note: "Asia, Africa, North America, South America, Antarctica, Europe, and Australia." },
      { type: "q", term: "What is the smallest country in the world?", def: "Vatican City", note: "It covers only about 44 hectares inside Rome." },
      { type: "q", term: "Which planet is known as the Red Planet?", def: "Mars", note: "Iron oxide (rust) on its surface gives it a reddish color." },
      { type: "q", term: "What is the tallest mountain on Earth?", def: "Mount Everest", note: "It rises about 8,849 meters above sea level." },
      { type: "q", term: "What is the longest river in the world?", def: "The Nile", note: "It flows about 6,650 km through northeastern Africa (the Amazon is a close rival)." },
      { type: "q", term: "How many bones are in the adult human body?", def: "206", note: "Babies are born with about 300, which fuse together as they grow." },
      { type: "tf", term: "The Sahara is the largest hot desert in the world.", def: "True", note: "It spans about 9.2 million square kilometers across North Africa." },
      { type: "tf", term: "The Amazon rainforest produces about 20% of the world's oxygen.", def: "True", note: "It's often called the 'lungs of the planet,' though the exact share is debated." },
    ],
  },
};

const BADGES = [
  { id: "b1", name: "First Card", desc: "Create your first flashcard", icon: "C", xp: 10, rarity: "common", cat: "Getting Started" },
  { id: "b2", name: "Scholar", desc: "Study for 7 days in a row", icon: "S", xp: 50, rarity: "rare", cat: "Streaks" },
  { id: "b3", name: "Quiz Master", desc: "Score 100% on a quiz", icon: "Q", xp: 30, rarity: "rare", cat: "Mastery" },
  { id: "b4", name: "Night Owl", desc: "Study after 11 PM", icon: "N", xp: 15, rarity: "common", cat: "Special" },
  { id: "b5", name: "Collector", desc: "Create 5 study sets", icon: "5", xp: 40, rarity: "rare", cat: "Collector" },
  { id: "b6", name: "Speed Demon", desc: "Finish Match game in under 30s", icon: "SD", xp: 35, rarity: "epic", cat: "Mastery" },
  { id: "b7", name: "Legend", desc: "Reach Level 10", icon: "L", xp: 200, rarity: "legendary", cat: "Mastery" },
  { id: "b8", name: "Uploaded", desc: "Add your first file to the bin", icon: "U", xp: 10, rarity: "common", cat: "Getting Started" },
  { id: "b9", name: "AI Whisperer", desc: "Use the AI Tutor 10 times", icon: "AI", xp: 25, rarity: "rare", cat: "Special" },
  { id: "b10", name: "Snapper", desc: "Create flashcards from a photo", icon: "Ph", xp: 20, rarity: "common", cat: "Getting Started" },
  { id: "b11", name: "Planner", desc: "Add 3 test dates to the calendar", icon: "Pl", xp: 20, rarity: "common", cat: "Getting Started" },
  { id: "b12", name: "Unstoppable", desc: "Complete a 30-day study streak", icon: "30", xp: 150, rarity: "legendary", cat: "Streaks" },
  { id: "b13", name: "Polymath", desc: "Reach 100% mastery in every subject at once", icon: "PM", xp: 300, rarity: "mythical", cat: "Mastery" },
  { id: "b14", name: "Eternal Flame", desc: "Hold a 100-day study streak", icon: "EF", xp: 400, rarity: "mythical", cat: "Streaks" },
  { id: "b15", name: "The Architect", desc: "Build 50 study sets of your own", icon: "AR", xp: 350, rarity: "mythical", cat: "Collector" },
  { id: "b16", name: "Note Taker", desc: "Write your first note", icon: "NT", xp: 10, rarity: "common", cat: "Getting Started" },
  { id: "b17", name: "Shuffler", desc: "Shuffle a flashcard deck", icon: "SF", xp: 10, rarity: "common", cat: "Special" },
  { id: "b18", name: "Focused", desc: "Finish a focus session", icon: "FO", xp: 15, rarity: "common", cat: "Getting Started" },
  { id: "b19", name: "Customizer", desc: "Pick a profile character", icon: "CU", xp: 10, rarity: "common", cat: "Special" },
  { id: "b20", name: "Bin Diver", desc: "Add 5 files to the bin", icon: "BD", xp: 20, rarity: "common", cat: "Collector" },
  { id: "b21", name: "True Believer", desc: "Ace a true/false question", icon: "TF", xp: 15, rarity: "common", cat: "Mastery" },
  { id: "b22", name: "Quiz Whiz", desc: "Score 80% or higher on a test", icon: "QW", xp: 45, rarity: "rare", cat: "Mastery" },
  { id: "b23", name: "Linguist", desc: "Switch the app to another language", icon: "LG", xp: 30, rarity: "rare", cat: "Special" },
  { id: "b24", name: "Bookworm", desc: "Study 10 different sets", icon: "BW", xp: 50, rarity: "rare", cat: "Collector" },
  { id: "b25", name: "Deep Diver", desc: "Make a set from a PowerPoint or Excel file", icon: "DD", xp: 70, rarity: "epic", cat: "Mastery" },
  { id: "b26", name: "Centurion", desc: "Earn 1,000 total XP", icon: "1K", xp: 90, rarity: "epic", cat: "Mastery" },
  { id: "b27", name: "Flawless", desc: "Get a perfect score on 5 tests", icon: "FL", xp: 100, rarity: "epic", cat: "Mastery" },
  { id: "b28", name: "Marathoner", desc: "Study for 60 minutes in one focus session", icon: "MA", xp: 80, rarity: "epic", cat: "Streaks" },
];

const THEMES = {
  sage:   { primary: "#9CAF88", light: "#E6EADF", deep: "#4A6741", gold: "#D9B45C" },
  forest: { primary: "#4A6741", light: "#DDE5D6" },
  gold:   { primary: "#D9B45C", light: "#F6EBD2" },
  teal:   { primary: "#0d9488", light: "#ccfbf1", deep: "#0f766e", gold: "#D9B45C" },
  indigo: { primary: "#6366f1", light: "#e0e7ff" },
  rose:   { primary: "#e11d48", light: "#ffe4e6" },
  ocean:  { primary: "#0284c7", light: "#e0f2fe" },
  sunset: { primary: "#ea580c", light: "#fed7aa" },
  slate:  { primary: "#475569", light: "#e2e8f0" },
};

const BG_OPTIONS = {
  cream:     { hex: "#F0EAD6", dark: false, label: "Cream" },
  white:     { hex: "#ffffff", dark: false, label: "White" },
  mint:      { hex: "#f0fdf4", dark: false, label: "Mint" },
  lavender:  { hex: "#faf5ff", dark: false, label: "Lavender" },
  peach:     { hex: "#fff7ed", dark: false, label: "Peach" },
  sky:       { hex: "#f0f9ff", dark: false, label: "Sky" },
  charcoal:  { hex: "#1e293b", dark: true,  label: "Charcoal" },
  navy:      { hex: "#0f1729", dark: true,  label: "Deep Navy" },
  darkblue:  { hex: "#1a2744", dark: true,  label: "Dark Blue" },
  darkgreen: { hex: "#0d1f1a", dark: true,  label: "Dark Forest" },
  darkpurple:{ hex: "#1a1030", dark: true,  label: "Dark Purple" },
  midnight:  { hex: "#0a0e1a", dark: true,  label: "Midnight" },
};

// ============================================================
// LANGUAGES — chrome (nav, titles, key headings) translate live.
// Body content stays in English; missing entries fall back to English.
// ============================================================
const LANG_CODES = {
  English: "en", "Español": "es", "Français": "fr", "Deutsch": "de", "Português": "pt",
  "Italiano": "it", "中文": "zh", "日本語": "ja", "한국어": "ko", "العربية": "ar", "हिन्दी": "hi", "Русский": "ru",
};
const TRANSLATIONS = {
  "Home":            { es: "Inicio", fr: "Accueil", de: "Start", pt: "Início", it: "Home", zh: "主页", ja: "ホーム", ko: "홈", ar: "الرئيسية", hi: "होम", ru: "Главная" },
  "Explore":         { es: "Explorar", fr: "Explorer", de: "Entdecken", pt: "Explorar", it: "Esplora", zh: "探索", ja: "さがす", ko: "탐색", ar: "استكشاف", hi: "खोजें", ru: "Обзор" },
  "Calendar":        { es: "Calendario", fr: "Calendrier", de: "Kalender", pt: "Calendário", it: "Calendario", zh: "日历", ja: "カレンダー", ko: "캘린더", ar: "التقويم", hi: "कैलेंडर", ru: "Календарь" },
  "AI Tutor":        { es: "Tutor IA", fr: "Tuteur IA", de: "KI-Tutor", pt: "Tutor IA", it: "Tutor IA", zh: "AI 导师", ja: "AIチューター", ko: "AI 튜터", ar: "مدرّس الذكاء", hi: "एआई ट्यूटर", ru: "ИИ-репетитор" },
  "Focus Mode":      { es: "Modo concentración", fr: "Mode focus", de: "Fokusmodus", pt: "Modo foco", it: "Modalità focus", zh: "专注模式", ja: "集中モード", ko: "집중 모드", ar: "وضع التركيز", hi: "फोकस मोड", ru: "Фокус" },
  "Library":         { es: "Biblioteca", fr: "Bibliothèque", de: "Bibliothek", pt: "Biblioteca", it: "Libreria", zh: "资料库", ja: "ライブラリ", ko: "라이브러리", ar: "المكتبة", hi: "लाइब्रेरी", ru: "Библиотека" },
  "Resource Bin":    { es: "Archivos", fr: "Fichiers", de: "Dateien", pt: "Arquivos", it: "File", zh: "文件库", ja: "ファイル", ko: "파일", ar: "الملفات", hi: "फ़ाइलें", ru: "Файлы" },
  "Notes":           { es: "Notas", fr: "Notes", de: "Notizen", pt: "Notas", it: "Note", zh: "笔记", ja: "ノート", ko: "노트", ar: "الملاحظات", hi: "नोट्स", ru: "Заметки" },
  "Badges":          { es: "Insignias", fr: "Badges", de: "Abzeichen", pt: "Emblemas", it: "Distintivi", zh: "徽章", ja: "バッジ", ko: "배지", ar: "الأوسمة", hi: "बैज", ru: "Награды" },
  "Progress":        { es: "Progreso", fr: "Progrès", de: "Fortschritt", pt: "Progresso", it: "Progresso", zh: "进度", ja: "進捗", ko: "진행", ar: "التقدّم", hi: "प्रगति", ru: "Прогресс" },
  "Settings":        { es: "Ajustes", fr: "Paramètres", de: "Einstellungen", pt: "Configurações", it: "Impostazioni", zh: "设置", ja: "設定", ko: "설정", ar: "الإعدادات", hi: "सेटिंग्स", ru: "Настройки" },
  "Study":           { es: "Estudiar", fr: "Étudier", de: "Lernen", pt: "Estudar", it: "Studia", zh: "学习", ja: "学習", ko: "학습", ar: "دراسة", hi: "अध्ययन", ru: "Учёба" },
  "My Stuff":        { es: "Mis cosas", fr: "Mes affaires", de: "Meine Sachen", pt: "Minhas coisas", it: "Le mie cose", zh: "我的", ja: "マイデータ", ko: "내 항목", ar: "أغراضي", hi: "मेरा सामान", ru: "Моё" },
  "Create Set":      { es: "Crear conjunto", fr: "Créer un jeu", de: "Set erstellen", pt: "Criar conjunto", it: "Crea set", zh: "创建卡组", ja: "セット作成", ko: "세트 만들기", ar: "إنشاء مجموعة", hi: "सेट बनाएं", ru: "Создать набор" },
  "Welcome back!":   { es: "¡Bienvenido de nuevo!", fr: "Bon retour !", de: "Willkommen zurück!", pt: "Bem-vindo de volta!", it: "Bentornato!", zh: "欢迎回来！", ja: "おかえりなさい！", ko: "다시 오신 걸 환영해요!", ar: "مرحبًا بعودتك!", hi: "वापसी पर स्वागत है!", ru: "С возвращением!" },
  "day streak":      { es: "días seguidos", fr: "jours d'affilée", de: "Tage in Folge", pt: "dias seguidos", it: "giorni di fila", zh: "天连续", ja: "日連続", ko: "일 연속", ar: "أيام متتالية", hi: "दिन लगातार", ru: "дней подряд" },
  "Upcoming Tests":  { es: "Próximos exámenes", fr: "Examens à venir", de: "Anstehende Tests", pt: "Próximas provas", it: "Prossimi test", zh: "即将到来的考试", ja: "近日のテスト", ko: "다가오는 시험", ar: "الاختبارات القادمة", hi: "आगामी परीक्षाएं", ru: "Скоро тесты" },
  "Activities":      { es: "Actividades", fr: "Activités", de: "Aktivitäten", pt: "Atividades", it: "Attività", zh: "活动", ja: "アクティビティ", ko: "활동", ar: "الأنشطة", hi: "गतिविधियाँ", ru: "Занятия" },
  "Your Study Sets": { es: "Tus conjuntos", fr: "Vos jeux", de: "Deine Sets", pt: "Seus conjuntos", it: "I tuoi set", zh: "你的卡组", ja: "あなたのセット", ko: "내 세트", ar: "مجموعاتك", hi: "आपके सेट", ru: "Ваши наборы" },
  "View all":        { es: "Ver todo", fr: "Tout voir", de: "Alle ansehen", pt: "Ver tudo", it: "Vedi tutto", zh: "查看全部", ja: "すべて見る", ko: "모두 보기", ar: "عرض الكل", hi: "सभी देखें", ru: "Все" },
};
function makeTr(language) {
  const code = LANG_CODES[language] || "en";
  return (s) => (code === "en" ? s : (TRANSLATIONS[s] && TRANSLATIONS[s][code]) || s);
}


// ============================================================
// THEME HELPERS — all dark-aware colors live here
// ============================================================
function th(isDark) {
  return {
    bg:        isDark ? null : null, // set by BG_OPTIONS
    surface:   isDark ? "#ffffff14" : "#FBF8F0",
    surface2:  isDark ? "#ffffff0d" : "#F3EDE0",
    border:    isDark ? "#ffffff1a" : "#D8CFC0",
    text:      isDark ? "#e2e8f0"   : "#333333",
    textMuted: isDark ? "#94a3b8"   : "#6B655C",
    header:    isDark ? "#ffffff0f" : "#FBF8F0",
    inputBg:   isDark ? "#ffffff14" : "#FFFDF8",
    inputColor:isDark ? "#e2e8f0"   : "#333333",
  };
}

// ============================================================
// AUTH / SIGN-UP
// ============================================================
// Reject weak or guessable passwords (too short, too common, or based on the name/email).
function validatePassword(pw, name, email) {
  if (!pw || pw.length < 8) return "Password must be at least 8 characters.";
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return "Use at least one letter and one number.";
  const lower = pw.toLowerCase();
  const COMMON = ["password", "password1", "password123", "12345678", "123456789", "1234567890", "123456", "qwerty", "qwerty123", "qwertyuiop", "111111", "000000", "abc123", "letmein", "iloveyou", "admin", "welcome", "monkey", "dragon", "football", "sunshine", "princess", "1q2w3e4r", "asdfghjkl", "passw0rd"];
  if (COMMON.includes(lower)) return "That password is too common — pick something harder to guess.";
  const nameParts = String(name || "").toLowerCase().split(/\s+/).filter(p => p.length >= 3);
  if (nameParts.some(p => lower.includes(p))) return "Your password shouldn't contain your name.";
  const local = String(email || "").toLowerCase().split("@")[0];
  if (local && local.length >= 3 && lower.includes(local)) return "Your password shouldn't contain your email.";
  return null;
}

function AuthScreen({ col, isDark, T, onSignUp, onSignIn, onResetPassword }) {
  const [mode, setMode] = useState("signup");   // "signup" | "signin" | "forgot"
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [newPass, setNewPass] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
  const go = (m) => { setErr(""); setMode(m); setConfirm(""); setPassword(""); setNewPass(""); };

  const signup = () => {
    setErr("");
    if (!name.trim()) return setErr("Please enter your name.");
    if (!validEmail(email)) return setErr("Please enter a valid email address.");
    const pwErr = validatePassword(password, name, email);
    if (pwErr) return setErr(pwErr);
    if (password !== confirm) return setErr("Passwords don't match.");
    const e = onSignUp(name, email, password);
    if (e) setErr(e);
  };
  const signin = async () => {
    setErr("");
    if (!validEmail(email)) return setErr("Please enter a valid email address.");
    if (!password) return setErr("Please enter your password.");
    setBusy(true); const e = await onSignIn(email, password); setBusy(false); if (e) setErr(e);
  };
  const reset = async () => {
    setErr("");
    if (!validEmail(email)) return setErr("Enter the email linked to your account.");
    setBusy(true); const e = await onResetPassword(email, newPass); setBusy(false); if (e) setErr(e);
  };

  const Header = ({ title, sub }) => (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
        <div style={{ width: 38, height: 38, borderRadius: 11, background: `linear-gradient(135deg, ${col.primary}, ${col.primary}aa)`, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 18 }}>F</div>
        <div style={{ fontWeight: 800, fontSize: 20, color: T.text }}>F-Minus AI</div>
      </div>
      <div style={{ fontSize: 18, fontWeight: 800, color: T.text, marginTop: 18 }}>{title}</div>
      <div style={{ fontSize: 13, color: T.textMuted, marginTop: 4, marginBottom: 18, lineHeight: 1.5 }}>{sub}</div>
    </>
  );
  const label = { fontSize: 12, fontWeight: 600, color: T.textMuted };
  const wrap = { width: "100%", maxWidth: 400, background: T.surface, borderRadius: 24, padding: "34px 28px", boxShadow: isDark ? "0 24px 60px rgba(0,0,0,0.55)" : "0 24px 60px rgba(15,23,42,0.18)", border: `1px solid ${T.border}` };

  // ---- Forgot password (no code) ----
  if (mode === "forgot") {
    return (
      <div className="rise" style={wrap}>
        <Header title="Reset your password" sub="Enter the email on your account and choose a new password." />
        <label style={label}>Email</label>
        <Input T={T} type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" onKeyDown={e => e.key === "Enter" && reset()} style={{ width: "100%", marginTop: 5, marginBottom: 14 }} />
        <label style={label}>New password</label>
        <Input T={T} type="password" value={newPass} onChange={e => setNewPass(e.target.value)} placeholder="At least 8 characters, with a number" onKeyDown={e => e.key === "Enter" && reset()} style={{ width: "100%", marginTop: 5, marginBottom: 6 }} />
        {err && <div style={{ fontSize: 12, color: "#ef4444", marginBottom: 6 }}>{err}</div>}
        <Btn col={col} onClick={reset} style={{ width: "100%", padding: 12, marginTop: 10, fontSize: 15, opacity: busy ? 0.7 : 1 }}>{busy ? "Saving…" : "Set new password"}</Btn>
        <div style={{ fontSize: 13, color: T.textMuted, marginTop: 16, textAlign: "center" }}>
          <button onClick={() => go("signin")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontWeight: 700, fontSize: 13 }}>Back to sign in</button>
        </div>
      </div>
    );
  }

  const isSignup = mode === "signup";
  const onEnter = isSignup ? signup : signin;
  return (
    <div className="rise" style={wrap}>
      <Header title={isSignup ? "Create your account" : "Welcome back"} sub={isSignup ? "Set up your study account so we know your name and your progress is saved." : "Sign in to pick up right where you left off."} />

      {isSignup && (<>
        <label style={label}>Name</label>
        <Input T={T} value={name} onChange={e => setName(e.target.value)} placeholder="Your name" onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: 14 }} />
      </>)}

      <label style={label}>Email</label>
      <Input T={T} type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: 14 }} />

      <label style={label}>Password</label>
      <Input T={T} type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder={isSignup ? "At least 8 characters, with a number" : "Your password"} onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: isSignup ? 14 : 6 }} />

      {isSignup && (<>
        <label style={label}>Confirm password</label>
        <Input T={T} type="password" value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="Re-enter your password" onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: 6 }} />
      </>)}

      {!isSignup && (
        <div style={{ textAlign: "right", marginBottom: 4 }}>
          <button onClick={() => go("forgot")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>Forgot password?</button>
        </div>
      )}

      {err && <div style={{ fontSize: 12, color: "#ef4444", marginBottom: 6, marginTop: 4 }}>{err}</div>}

      <Btn col={col} onClick={onEnter} style={{ width: "100%", padding: 12, marginTop: 10, fontSize: 15, opacity: busy ? 0.7 : 1 }}>
        {isSignup ? "Create account & start" : (busy ? "Signing in…" : "Sign in")}
      </Btn>

      <div style={{ fontSize: 13, color: T.textMuted, marginTop: 16, textAlign: "center" }}>
        {isSignup ? "Already have an account?" : "New here?"}{" "}
        <button onClick={() => go(isSignup ? "signin" : "signup")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontWeight: 700, fontSize: 13 }}>
          {isSignup ? "Sign in" : "Create one"}
        </button>
      </div>
      <div style={{ fontSize: 11, color: T.textMuted, marginTop: 12, lineHeight: 1.5, textAlign: "center" }}>
        Accounts and progress are stored on this device.
      </div>
    </div>
  );
}

// ============================================================
// MAIN APP
// ============================================================
export default function FMinusAI() {
  const [page, setPage] = useState("home");
  const [sets, setSets] = useState(INITIAL_SETS);
  const [binFiles, setBinFiles] = useState([]);
  const [testEvents, setTestEvents] = useState([
    { id: "e1", title: "Biology Midterm", date: new Date(Date.now() + 5 * 86400000).toISOString().split("T")[0], color: "#4ade80" },
    { id: "e2", title: "Algebra Quiz",    date: new Date(Date.now() + 12 * 86400000).toISOString().split("T")[0], color: "#60a5fa" },
  ]);
  const [notes, setNotes] = useState([]);
  const [xp, setXp] = useState(120);
  const [streak] = useState(4);
  const [earnedBadges, setEarnedBadges] = useState(["b1", "b8"]);
  const [notifications, setNotifications] = useState([]);
  const [badgePopup, setBadgePopup] = useState(null);
  const [theme, setTheme] = useState("teal");
  const [bgKey, setBgKey] = useState("cream");
  const [soundOn, setSoundOn] = useState(true);
  const [language, setLanguage] = useState("English");
  const [avatar, setAvatar] = useState("bob");
  const [userName, setUserName] = useState("Student");
  const [activeSet, setActiveSet] = useState(null);
  const [studyMode, setStudyMode] = useState(null);
  const [sidebarHovered, setSidebarHovered] = useState(false);
  const [tutorMessages, setTutorMessages] = useState([
    { role: "ai", text: `Hi! How can I help you with your studying, Student?` }
  ]);
  const [tutorPrompt, setTutorPrompt] = useState(null); // {text, mode} sent from Notes highlight → Tutor
  const [tutorNoteId, setTutorNoteId] = useState(null); // note the tutor is currently "looking at"
  const [account, setAccount] = useState(null);   // { name, email } once signed in
  const [accounts, setAccounts] = useState({});    // registry: { emailLower: { name, email, password } }
  const [bootLoaded, setBootLoaded] = useState(false); // becomes true after storage is read

  const col = THEMES[theme];
  const bgOpt = BG_OPTIONS[bgKey];
  const isDark = bgOpt.dark;
  const T = th(isDark);

  const addXP = useCallback((amount) => {
    setXp(prev => {
      const next = prev + amount;
      if (Math.floor(prev / 100) < Math.floor(next / 100)) {
        if (soundOn) playSound("levelup");
        addNotification("Level Up! You are now level " + (Math.floor(next / 100) + 1));
      }
      return next;
    });
  }, [soundOn]);

  const addNotification = (msg) => {
    const id = Date.now();
    setNotifications(prev => [{ id, msg, time: new Date().toLocaleTimeString() }, ...prev.slice(0, 19)]);
    setTimeout(() => setNotifications(prev => prev.filter(n => n.id !== id)), 4000);
  };

  const earnBadge = (badgeId) => {
    if (!earnedBadges.includes(badgeId)) {
      setEarnedBadges(prev => [...prev, badgeId]);
      const b = BADGES.find(b => b.id === badgeId);
      if (b) { setBadgePopup(b); addXP(b.xp); if (soundOn) playSound("achieve"); }
    }
  };
  useEffect(() => {
    if (!badgePopup) return;
    const t = setTimeout(() => setBadgePopup(null), 4800);
    return () => clearTimeout(t);
  }, [badgePopup]);

  const level = Math.floor(xp / 100) + 1;
  const xpInLevel = xp % 100;

  const navigate = (p) => { if (soundOn) playSound("nav"); setPage(p); };

  const tr = makeTr(language);

  // Keep the tutor greeting personalized until the student starts chatting
  useEffect(() => {
    setTutorMessages(prev => (prev.length === 1 && prev[0].role === "ai"
      ? [{ role: "ai", text: `Hi! How can I help you with your studying, ${userName || "there"}?` }]
      : prev));
  }, [userName]);

  // ---- Per-account storage ----------------------------------------------
  // Each account's progress lives under its own key, so accounts never mix.
  const sget = async (k) => { try { const r = await window.storage.get(k); return r && r.value ? r.value : null; } catch (e) { return null; } };
  const sset = (k, v) => { if (typeof window === "undefined" || !window.storage) return; try { const p = window.storage.set(k, typeof v === "string" ? v : JSON.stringify(v)); if (p && p.catch) p.catch(() => {}); } catch (e) {} };
  const sdel = (k) => { if (typeof window === "undefined" || !window.storage) return; try { const p = window.storage.delete(k); if (p && p.catch) p.catch(() => {}); } catch (e) {} };
  const userKey = (email) => "fminus_user:" + String(email).toLowerCase();

  // A brand-new account starts completely clean — nothing carried over.
  const freshData = (name) => ({
    name, sets: [], xp: 0, earnedBadges: [], notes: [], testEvents: [],
    avatar: "bob", theme: "teal", bgKey: "cream", language: "English",
  });

  // Push a saved (or fresh) data blob into the live app state.
  const applyData = (d) => {
    setSets(Array.isArray(d.sets) ? d.sets : INITIAL_SETS);
    setXp(Number.isFinite(d.xp) ? d.xp : 0);
    setEarnedBadges(Array.isArray(d.earnedBadges) ? d.earnedBadges : []);
    setNotes(Array.isArray(d.notes) ? d.notes : []);
    setTestEvents(Array.isArray(d.testEvents) ? d.testEvents : []);
    setAvatar(d.avatar || "bob");
    setTheme(d.theme || "teal");
    setBgKey(d.bgKey || "cream");
    setLanguage(d.language || "English");
    setUserName(d.name || "Student");
    setTutorMessages([{ role: "ai", text: `Hi! How can I help you with your studying, ${d.name || "there"}?` }]);
  };

  // On mount: one-time wipe of any old accounts, then restore the registry + last session.
  useEffect(() => {
    if (typeof window === "undefined" || !window.storage) { setBootLoaded(true); return; }
    (async () => {
      const VERSION = "v3-pw"; // bump to force a clean reset of all stored accounts
      const ver = await sget("fminus_version");
      if (ver !== VERSION) {
        // Delete everything this app has ever stored, then mark the new version.
        let keys = [];
        try { const listed = await window.storage.list("fminus_"); if (listed && Array.isArray(listed.keys)) keys = listed.keys; } catch (e) {}
        const known = ["fminus_accounts", "fminus_session", "fminus_account", "fminus_language", "fminus_avatar", "fminus_name", "fminus_theme", "fminus_bg", "fminus_notes", "fminus_sets", "fminus_xp", "fminus_badges", "fminus_events"];
        for (const k of new Set([...keys, ...known])) { try { await window.storage.delete(k); } catch (e) {} }
        sset("fminus_version", VERSION);
        setAccounts({});
        setBootLoaded(true);
        return; // fresh start — show the sign-up screen
      }
      let reg = {};
      const regRaw = await sget("fminus_accounts"); if (regRaw) { try { reg = JSON.parse(regRaw) || {}; } catch (e) {} }
      setAccounts(reg);
      const session = await sget("fminus_session");
      if (session && reg[session]) {
        const dataRaw = await sget(userKey(session));
        let data = freshData(reg[session].name);
        if (dataRaw) { try { data = { ...data, ...JSON.parse(dataRaw) }; } catch (e) {} }
        applyData(data);
        setAccount(reg[session]);
      }
      setBootLoaded(true);
    })();
  }, []);

  // Save the signed-in account's whole progress whenever anything changes.
  useEffect(() => {
    if (!bootLoaded || !account) return;
    sset(userKey(account.email), { name: userName, sets, xp, earnedBadges, notes, testEvents, avatar, theme, bgKey, language });
  }, [bootLoaded, account, userName, sets, xp, earnedBadges, notes, testEvents, avatar, theme, bgKey, language]);

  const normEmail = (e) => String(e || "").trim().toLowerCase();

  // Create a new account (wiped clean) and sign in — no email verification.
  const signUp = (name, email, password) => {
    const key = normEmail(email);
    if (!name.trim()) return "Please enter your name.";
    if (accounts[key]) return "An account with that email already exists — try signing in.";
    const pwErr = validatePassword(password, name, email);
    if (pwErr) return pwErr;
    const acc = { name: name.trim(), email: email.trim(), password };
    const next = { ...accounts, [key]: acc };
    setAccounts(next); sset("fminus_accounts", next);
    applyData(freshData(acc.name));            // wipe everything for the new account
    sset(userKey(key), freshData(acc.name));
    setAccount(acc); sset("fminus_session", key);
    addNotification(`Welcome, ${acc.name}!`);
    return null;
  };

  // Sign in to an existing account (checking the password) and load its progress.
  const signInExisting = async (email, password) => {
    const key = normEmail(email);
    const acc = accounts[key];
    if (!acc) return "No account found with that email — create one instead.";
    if (password !== acc.password) return "Incorrect password.";
    let data = freshData(acc.name);
    const dataRaw = await sget(userKey(key));
    if (dataRaw) { try { data = { ...data, ...JSON.parse(dataRaw) }; } catch (e) {} }
    applyData(data);
    setAccount(acc); sset("fminus_session", key);
    addNotification(`Welcome back, ${acc.name}!`);
    return null;
  };

  // Forgot password: if the email is on file, set a new password directly.
  const resetPassword = async (email, newPassword) => {
    const key = normEmail(email);
    if (!accounts[key]) return "No account found with that email.";
    const pwErr = validatePassword(newPassword, accounts[key].name, accounts[key].email);
    if (pwErr) return pwErr;
    const acc = { ...accounts[key], password: newPassword };
    const next = { ...accounts, [key]: acc };
    setAccounts(next); sset("fminus_accounts", next);
    let data = freshData(acc.name);
    const dataRaw = await sget(userKey(key));
    if (dataRaw) { try { data = { ...data, ...JSON.parse(dataRaw) }; } catch (e) {} }
    applyData(data);
    setAccount(acc); sset("fminus_session", key);
    addNotification("Password updated — you're signed in.");
    return null;
  };

  const signOut = () => { sdel("fminus_session"); setAccount(null); setPage("home"); };

  const sharedProps = { col, isDark, T, navigate, addXP, earnBadge, addNotification, soundOn, tr };

  // Quick 5: a fast burst built from the cards you're weakest on, across all your sets.
  const startQuick5 = () => {
    const all = sets.flatMap(s => s.cards.map(c => ({ ...c })));
    if (all.length < 3) { addNotification("Add a few study sets first — try Explore!"); navigate("explore"); return; }
    all.sort(() => Math.random() - 0.5).sort((a, b) => (a.confidence || 0) - (b.confidence || 0));
    const quick = { id: "quick5", title: "Quick 5", subject: "Mixed", folder: "", color: col.primary, cards: all.slice(0, Math.min(5, all.length)) };
    setActiveSet(quick); setStudyMode("test"); if (soundOn) playSound("start"); setPage("study");
  };

  // Send highlighted note text to the AI Tutor (mode "explain" or "diagram").
  const sendToTutor = (text, mode) => { setTutorPrompt({ text, mode }); if (soundOn) playSound("nav"); setPage("tutor"); };
  // Open a whole note with the AI Tutor — it can read it, edit it, and diagram it.
  const openNoteInTutor = (noteId) => { setTutorNoteId(noteId); if (soundOn) playSound("nav"); setPage("tutor"); };

  const pages = {
    home:     <HomePage sets={sets} testEvents={testEvents} xp={xp} level={level} xpInLevel={xpInLevel} streak={streak} onQuick5={startQuick5} {...sharedProps} />,
    library:  <LibraryPage sets={sets} setSets={setSets} setActiveSet={setActiveSet} setStudyMode={setStudyMode} {...sharedProps} />,
    study:    activeSet && studyMode ? <StudyPage set={activeSet} mode={studyMode} setSets={setSets} {...sharedProps} /> : null,
    createSet:<CreateSetPage sets={sets} setSets={setSets} {...sharedProps} />,
    bin:      <BinPage binFiles={binFiles} setBinFiles={setBinFiles} setSets={setSets} sets={sets} setNotes={setNotes} setActiveSet={setActiveSet} setStudyMode={setStudyMode} {...sharedProps} />,
    calendar: <CalendarPage testEvents={testEvents} setTestEvents={setTestEvents} {...sharedProps} />,
    tutor:    <TutorPage messages={tutorMessages} setMessages={setTutorMessages} sets={sets} setSets={setSets} binFiles={binFiles} testEvents={testEvents} xp={xp} level={level} initialPrompt={tutorPrompt} clearPrompt={() => setTutorPrompt(null)} notes={notes} setNotes={setNotes} attachedNoteId={tutorNoteId} clearAttachedNote={() => setTutorNoteId(null)} setActiveSet={setActiveSet} setStudyMode={setStudyMode} {...sharedProps} />,
    explore:  <ExplorePage sets={sets} setSets={setSets} {...sharedProps} />,
    notes:    <NotesPage notes={notes} setNotes={setNotes} setSets={setSets} setActiveSet={setActiveSet} setStudyMode={setStudyMode} sendToTutor={sendToTutor} openNoteInTutor={openNoteInTutor} {...sharedProps} />,
    progress: <ProgressPage sets={sets} xp={xp} level={level} xpInLevel={xpInLevel} streak={streak} earnedBadges={earnedBadges} {...sharedProps} />,
    badges:   <BadgesPage earnedBadges={earnedBadges} {...sharedProps} />,
    settings: <SettingsPage theme={theme} setTheme={setTheme} bgKey={bgKey} setBgKey={setBgKey} soundOn={soundOn} setSoundOn={setSoundOn} language={language} setLanguage={setLanguage} avatar={avatar} setAvatar={setAvatar} userName={userName} setUserName={setUserName} account={account} onSignOut={signOut} level={level} xp={xp} xpInLevel={xpInLevel} {...sharedProps} />,
  };

  const navGroups = [
    { label: null, items: [{ id: "home", label: "Home" }] },
    {
      label: "Study", items: [
        { id: "explore",  label: "Explore" },
        { id: "calendar", label: "Calendar" },
        { id: "tutor",    label: "AI Tutor" },
      ]
    },
    {
      label: "My Stuff", items: [
        { id: "library", label: "Library" },
        { id: "bin",     label: "Resource Bin" },
        { id: "notes",   label: "Notes" },
      ]
    },
    {
      label: "Progress", items: [
        { id: "badges",   label: "Badges" },
        { id: "progress", label: "Progress" },
      ]
    },
  ];

  // Sidebar: always visible as a thin rail; expands on hover
  // Material Design standard: 256px navigation drawer, 56px collapsed icon rail
  const sidebarW = sidebarHovered ? 256 : 56;

  // Before the app shows, wait for storage, then require an account.
  if (!bootLoaded || !account) {
    return (
      <div style={{ minHeight: "100vh", background: bgOpt.hex, color: T.text, fontFamily: "'Inter', system-ui, sans-serif", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
        <style>{`
          @keyframes rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
          input, textarea, button, select { font-family: inherit; }
          .rise { animation: rise .5s cubic-bezier(.22,.61,.36,1) both; }
          button { transition: filter .15s ease, transform .12s ease; }
          button:hover:not(:disabled) { filter: brightness(0.93); }
          button:active:not(:disabled) { transform: translateY(1px); }
          input { color-scheme: ${isDark ? "dark" : "light"}; }
        `}</style>
        {!bootLoaded
          ? <div style={{ color: T.textMuted, fontSize: 14 }}>Loading your account…</div>
          : <AuthScreen col={col} isDark={isDark} T={T} onSignUp={signUp} onSignIn={signInExisting} onResetPassword={resetPassword} />}
      </div>
    );
  }

  return (
    <div style={{
      display: "flex", height: "100vh", background: bgOpt.hex, color: T.text,
      fontFamily: "'Inter', system-ui, sans-serif", overflow: "hidden",
      "--sh-sm": isDark ? "0 1px 2px rgba(0,0,0,0.45)" : "0 1px 3px rgba(15,23,42,0.06)",
      "--sh-md": isDark ? "0 6px 18px rgba(0,0,0,0.45)" : "0 6px 18px rgba(15,23,42,0.09)",
      "--sh-lg": isDark ? "0 18px 44px rgba(0,0,0,0.55)" : "0 18px 44px rgba(15,23,42,0.16)",
      "--sh-lift": isDark ? "0 14px 30px rgba(0,0,0,0.55)" : "0 14px 30px rgba(15,23,42,0.14)",
      "--hairline": T.border,
    }}>
      <style>{`
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; } ::-webkit-scrollbar-track { background: transparent; } ::-webkit-scrollbar-thumb { background: #94a3b833; border-radius: 4px; }
        input, textarea, select { color-scheme: ${isDark ? "dark" : "light"}; }
        input, textarea, button, select { font-family: inherit; }
        @keyframes slideIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes blink { 0%, 50% { opacity: 1; } 51%, 100% { opacity: 0; } }
        @keyframes bounceDot { 0%, 80%, 100% { transform: translateY(0); opacity: .45; } 40% { transform: translateY(-6px); opacity: 1; } }
        @keyframes badgeIn { from { opacity: 0; transform: translateX(40px) scale(0.9); } to { opacity: 1; transform: translateX(0) scale(1); } }
        @keyframes badgePulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.08); } }
        .caret { display: inline-block; width: 7px; height: 1.05em; transform: translateY(2px); margin-left: 1px; border-radius: 2px; background: currentColor; animation: blink 1s steps(1) infinite; }
        /* Depth system: cards lead with shadow, not borders */
        .card { border: 1px solid transparent !important; box-shadow: var(--sh-sm); transition: transform .26s cubic-bezier(.22,.61,.36,1), box-shadow .26s cubic-bezier(.22,.61,.36,1), filter .18s ease; }
        .card-md { box-shadow: var(--sh-md) !important; }
        .lift { cursor: pointer; }
        .lift:hover { transform: translateY(-4px); box-shadow: var(--sh-lift) !important; }
        .rise { animation: rise .5s cubic-bezier(.22,.61,.36,1) both; }
        /* Buttons: smooth, and darken under the cursor for clear hover feedback */
        button { transition: transform .12s cubic-bezier(.22,.61,.36,1), box-shadow .2s ease, border-color .2s ease, background .2s ease, opacity .2s ease, filter .15s ease; }
        button:hover:not(:disabled) { filter: brightness(0.92); }
        button:active:not(:disabled) { transform: translateY(1px); filter: brightness(0.86); }
        /* 3D flashcard flip */
        .flip-scene { perspective: 1400px; }
        .flip-card { position: relative; transform-style: preserve-3d; transition: transform .6s cubic-bezier(.22,.68,.28,1); }
        .flip-card.is-flipped { transform: rotateY(180deg); }
        .flip-face { position: absolute; inset: 0; backface-visibility: hidden; -webkit-backface-visibility: hidden; display: flex; align-items: center; justify-content: center; }
        .flip-back { transform: rotateY(180deg); }
      `}</style>

      {/* ── SIDEBAR ── */}
      <aside
        onMouseEnter={() => setSidebarHovered(true)}
        onMouseLeave={() => setSidebarHovered(false)}
        style={{
          width: sidebarW, minWidth: sidebarW, flexShrink: 0,
          transition: "width 0.22s cubic-bezier(.4,0,.2,1), min-width 0.22s cubic-bezier(.4,0,.2,1)",
          background: T.header, borderRight: `1px solid ${T.border}`,
          display: "flex", flexDirection: "column",
          overflow: "hidden", zIndex: 50,
          backdropFilter: "blur(12px)",
        }}>
        {/* Logo */}
        <div style={{ height: 56, display: "flex", alignItems: "center", padding: "0 14px", borderBottom: `1px solid ${T.border}`, flexShrink: 0, overflow: "hidden" }}>
          <div style={{ width: 24, height: 24, borderRadius: 6, background: col.primary, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 12, fontWeight: 800 }}>F</div>
          {sidebarHovered && <span style={{ marginLeft: 10, fontWeight: 800, fontSize: 15, color: col.primary, whiteSpace: "nowrap", animation: "fadeIn 0.15s ease" }}>F-Minus AI</span>}
        </div>

        {/* XP bar when expanded */}
        {sidebarHovered && (
          <div style={{ padding: "10px 14px", borderBottom: `1px solid ${T.border}`, animation: "fadeIn 0.15s ease" }}>
            <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>Level {level} — {xp} XP</div>
            <div style={{ background: T.border, borderRadius: 4, height: 4 }}>
              <div style={{ width: `${xpInLevel}%`, background: col.primary, height: 4, borderRadius: 4, transition: "width 0.5s" }} />
            </div>
          </div>
        )}

        {/* Nav */}
        <nav style={{ flex: 1, overflowY: "auto", overflowX: "hidden", padding: "8px 6px" }}>
          {navGroups.map((group, gi) => (
            <div key={gi}>
              {group.label && sidebarHovered && (
                <div style={{ fontSize: 10, fontWeight: 700, color: T.textMuted, textTransform: "uppercase", letterSpacing: "0.08em", padding: "10px 8px 4px", animation: "fadeIn 0.15s ease" }}>{tr(group.label)}</div>
              )}
              {group.label && !sidebarHovered && gi > 0 && (
                <div style={{ height: 1, background: T.border, margin: "6px 4px" }} />
              )}
              {group.items.map(item => (
                <button key={item.id} onClick={() => navigate(item.id)} title={tr(item.label)} style={{
                  display: "flex", alignItems: "center", gap: 10, width: "100%",
                  minHeight: 44, // WCAG minimum touch target
                  padding: sidebarHovered ? "8px 12px" : "9px 0",
                  justifyContent: sidebarHovered ? "flex-start" : "center",
                  borderRadius: 10, border: "none", cursor: "pointer",
                  fontSize: 14, fontWeight: page === item.id ? 600 : 400,
                  background: page === item.id ? (isDark ? col.primary + "33" : col.light) : "transparent",
                  color: page === item.id ? col.primary : T.textMuted,
                  transition: "all 0.15s", marginBottom: 4, whiteSpace: "nowrap", overflow: "hidden",
                }}>
                  <NavIcon id={item.id} active={page === item.id} col={col} />
                  {sidebarHovered && <span style={{ animation: "fadeIn 0.15s ease" }}>{tr(item.label)}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>

        {/* Settings at bottom */}
        <div style={{ padding: "8px 6px", borderTop: `1px solid ${T.border}`, flexShrink: 0 }}>
          <button onClick={() => navigate("settings")} title="Settings" style={{
            display: "flex", alignItems: "center", gap: 10, width: "100%",
            padding: sidebarHovered ? "8px 10px" : "9px 0",
            justifyContent: sidebarHovered ? "flex-start" : "center",
            borderRadius: 8, border: "none", cursor: "pointer",
            background: page === "settings" ? (isDark ? col.primary + "33" : col.light) : "transparent",
            color: page === "settings" ? col.primary : T.textMuted,
            transition: "all 0.15s", whiteSpace: "nowrap", overflow: "hidden",
          }}>
            <SettingsIcon size={18} color={page === "settings" ? col.primary : T.textMuted} />
            {sidebarHovered && <span style={{ fontSize: 13, fontWeight: page === "settings" ? 600 : 400, animation: "fadeIn 0.15s ease" }}>{tr("Settings")}</span>}
          </button>
        </div>
      </aside>

      {/* ── MAIN ── */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
        {/* Top bar */}
        <header style={{
          height: 56, display: "flex", alignItems: "center", padding: "0 20px", gap: 12,
          background: T.header, borderBottom: `1px solid ${T.border}`,
          flexShrink: 0, backdropFilter: "blur(12px)",
        }}>
          <span style={{ fontWeight: 800, fontSize: 16, color: col.primary, flex: 1 }}>
            {tr(PAGE_TITLES[page]) || "F-Minus AI"}
          </span>
          <NotificationBell notifications={notifications} setNotifications={setNotifications} col={col} isDark={isDark} T={T} />
          {(() => { const av = AVATARS.find(a => a.id === avatar) || AVATARS[0]; return (
            <button onClick={() => navigate("settings")} title="Profile" style={{ width: 36, height: 36, borderRadius: "50%", background: "#fff", border: `2.5px solid ${av.color}`, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, boxShadow: "var(--sh-sm)", overflow: "hidden", padding: 0 }}>
              <AvatarGlyph id={av.id} size={30} color="#15212e" />
            </button>
          ); })()}
        </header>

        {/* Page content */}
        <main style={{ flex: 1, overflowY: "auto", padding: 0 }}>
          {page === "study" && pages.study ? pages.study : pages[page] || pages.home}
        </main>
      </div>

      {/* Feedback button */}
      <FeedbackButton col={col} isDark={isDark} T={T} addNotification={addNotification} />

      {/* Toast */}
      <ToastStack notifications={notifications} isDark={isDark} col={col} />
      <BadgePopup badge={badgePopup} onClose={() => setBadgePopup(null)} onView={() => { setBadgePopup(null); navigate("badges"); }} col={col} isDark={isDark} T={T} />
    </div>
  );
}

const PAGE_TITLES = {
  home: "Home", library: "Library", createSet: "Create Set", bin: "Resource Bin",
  calendar: "Calendar", tutor: "AI Tutor", explore: "Explore", notes: "Notes",
  progress: "Progress", badges: "Badges", settings: "Settings",
  study: "Study",
};

// ── SVG icons (no emoji) ──
function NavIcon({ id, active, col }) {
  const c = active ? col.primary : "currentColor";
  const icons = {
    home:     <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9.5L9 3l6 6.5"/><path d="M5 8v8h3v-4h2v4h3V8"/></svg>,
    explore:  <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="9" r="7"/><polygon points="12,6 7,9 10,14 15,11" fill={c} stroke="none"/></svg>,
    calendar: <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="3" width="14" height="14" rx="2"/><path d="M5 1v4M11 1v4M2 8h14"/></svg>,
    tutor:    <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>,
    focus:    <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="9" r="7"/><path d="M9 5v4l3 3"/></svg>,
    library:  <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="3" width="4" height="12" rx="1"/><rect x="8" y="3" width="4" height="12" rx="1"/><rect x="14" y="3" width="2" height="12" rx="1"/></svg>,
    bin:      <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="5" width="14" height="11" rx="2"/><path d="M1 5h14M6 5V3h4v2"/></svg>,
    notes:    <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="3" y="2" width="12" height="14" rx="2"/><path d="M6 6h6M6 9h6M6 12h4"/></svg>,
    snap:     <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="5" width="14" height="11" rx="2"/><circle cx="9" cy="11" r="3"/><path d="M6 5l1.5-2h3L12 5"/></svg>,
    badges:   <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><polygon points="9,2 11.4,7 17,7.6 12.8,11.5 14,17 9,14.3 4,17 5.2,11.5 1,7.6 6.6,7"/></svg>,
    progress: <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><polyline points="2,14 6,9 10,11 14,5"/><path d="M2 16h14"/></svg>,
  };
  return icons[id] || <div style={{ width: 18, height: 18, borderRadius: 4, background: c, opacity: 0.5 }} />;
}
function SettingsIcon({ size = 18, color = "currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

// ── Notification bell ──
function NotificationBell({ notifications, setNotifications, col, isDark, T }) {
  const [open, setOpen] = useState(false);
  const ref = useRef();
  useEffect(() => {
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", h); return () => document.removeEventListener("mousedown", h);
  }, []);
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button onClick={() => setOpen(!open)} style={{ background: "none", border: "none", cursor: "pointer", padding: 6, position: "relative", color: T.textMuted, display: "flex", alignItems: "center" }}>
        <svg width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 2a6 6 0 016 6v3l1.5 3H1.5L3 11V8a6 6 0 016-6z"/><path d="M7 17a2 2 0 004 0"/></svg>
        {notifications.length > 0 && <span style={{ position: "absolute", top: 4, right: 4, width: 8, height: 8, background: "#ef4444", borderRadius: "50%" }} />}
      </button>
      {open && (
        <div style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", width: 290, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, boxShadow: "0 8px 30px rgba(0,0,0,0.2)", zIndex: 200, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", borderBottom: `1px solid ${T.border}`, display: "flex", justifyContent: "space-between" }}>
            <span style={{ fontWeight: 600, fontSize: 13, color: T.text }}>Notifications</span>
            <button onClick={() => setNotifications([])} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 11 }}>Clear all</button>
          </div>
          <div style={{ maxHeight: 300, overflowY: "auto" }}>
            {notifications.length === 0
              ? <div style={{ padding: "20px 16px", textAlign: "center", color: T.textMuted, fontSize: 13 }}>No notifications</div>
              : notifications.map(n => (
                <div key={n.id} style={{ padding: "10px 16px", borderBottom: `1px solid ${T.border}`, display: "flex", justifyContent: "space-between", fontSize: 13, color: T.text }}>
                  <span>{n.msg}</span>
                  <button onClick={() => setNotifications(prev => prev.filter(x => x.id !== n.id))} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, marginLeft: 8 }}>x</button>
                </div>
              ))
            }
          </div>
        </div>
      )}
    </div>
  );
}

function BadgePopup({ badge, onClose, onView, col, isDark, T }) {
  if (!badge) return null;
  const rc = { common: "#94a3b8", rare: "#3b82f6", epic: "#a855f7", legendary: "#f59e0b", mythical: "#db2777" }[badge.rarity] || col.primary;
  return (
    <div style={{ position: "fixed", right: 20, bottom: 20, zIndex: 60, width: 300, maxWidth: "calc(100vw - 40px)", animation: "badgeIn 0.5s cubic-bezier(.16,1,.3,1) both" }}>
      <div className="card" style={{ background: T.surface, borderRadius: 16, padding: 14, display: "flex", alignItems: "center", gap: 13, boxShadow: `0 16px 44px ${rc}44, 0 6px 18px rgba(0,0,0,0.18)`, border: `1px solid ${rc}55` }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: `linear-gradient(135deg, ${rc}33, ${rc}14)`, boxShadow: `0 0 0 3px ${rc}22`, color: rc, animation: "badgePulse 1.4s ease-in-out infinite" }}>
          <BadgeIcon id={badge.id} color="currentColor" size={26} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase", color: rc }}>Badge unlocked</div>
          <div style={{ fontSize: 14, fontWeight: 800, color: T.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{badge.name}</div>
          <div style={{ fontSize: 11, color: T.textMuted, textTransform: "capitalize" }}>{badge.rarity} · +{badge.xp} XP</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, flexShrink: 0 }}>
          <button onClick={onView} style={{ padding: "5px 10px", background: rc, color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 700 }}>View</button>
          <button onClick={onClose} style={{ padding: "3px 10px", background: "transparent", color: T.textMuted, border: "none", cursor: "pointer", fontSize: 11 }}>Dismiss</button>
        </div>
      </div>
    </div>
  );
}

function ToastStack({ notifications, isDark, col }) {
  if (!notifications.length) return null;
  return (
    <div style={{ position: "fixed", bottom: 80, right: 24, zIndex: 300, display: "flex", flexDirection: "column", gap: 8, maxWidth: 320, pointerEvents: "none" }}>
      <div style={{ background: isDark ? "#1e293b" : "#1e293b", color: "#fff", padding: "10px 16px", borderRadius: 10, fontSize: 13, fontWeight: 500, boxShadow: "0 4px 20px rgba(0,0,0,0.25)", animation: "slideIn 0.3s ease", borderLeft: `3px solid ${col.primary}` }}>
        {notifications[0].msg}
      </div>
    </div>
  );
}

function FeedbackButton({ col, isDark, T, addNotification }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  return (
    <div style={{ position: "fixed", bottom: 24, right: 24, zIndex: 200 }}>
      {open && (
        <div style={{ position: "absolute", bottom: "calc(100% + 10px)", right: 0, width: 260, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, padding: 16, boxShadow: "0 8px 30px rgba(0,0,0,0.2)", animation: "slideIn 0.2s ease" }}>
          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8, color: T.text }}>Send Feedback</div>
          <textarea value={text} onChange={e => setText(e.target.value)} placeholder="Ideas, bugs, or praise..." style={{ width: "100%", height: 80, padding: 8, borderRadius: 8, border: `1px solid ${T.border}`, fontSize: 13, resize: "none", background: T.inputBg, color: T.inputColor }} />
          <button onClick={() => { if (text.trim()) { addNotification("Feedback sent — thank you!"); setText(""); setOpen(false); } }} style={{ marginTop: 8, width: "100%", padding: 8, background: col.primary, color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Send</button>
        </div>
      )}
      <button onClick={() => setOpen(!open)} title="Send feedback" style={{ width: 40, height: 40, borderRadius: "50%", background: col.primary, color: "#fff", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 4px 14px rgba(0,0,0,0.2)" }}>
        <svg width="18" height="18" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round"><path d="M15 3H3a1 1 0 00-1 1v9a1 1 0 001 1h10l3 3V4a1 1 0 00-1-1z"/></svg>
      </button>
    </div>
  );
}

// ── Empty state (icon + message instead of plain gray text) ──
function EmptyState({ T, col, title, hint }) {
  return (
    <div style={{ textAlign: "center", padding: "48px 24px", color: T.textMuted }}>
      <div style={{ width: 56, height: 56, borderRadius: 16, margin: "0 auto 14px", display: "flex", alignItems: "center", justifyContent: "center", background: col.primary + "14", color: col.primary }}>
        <svg width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="3" width="18" height="20" rx="3"/><path d="M9 8h8M9 12h8M9 16h5"/></svg>
      </div>
      <div style={{ fontSize: 14, fontWeight: 700, color: T.text }}>{title}</div>
      {hint && <div style={{ fontSize: 12, marginTop: 4 }}>{hint}</div>}
    </div>
  );
}

// ── Distinct SVG glyph per badge (replaces single-letter icons) ──
function BadgeIcon({ id, color = "currentColor", size = 22 }) {
  const p = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: color, strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" };
  const glyphs = {
    b1: <svg {...p}><rect x="3" y="5" width="18" height="13" rx="2"/><path d="M3 9h18"/></svg>,
    b2: <svg {...p}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8"/></svg>,
    b3: <svg {...p}><path d="M5 4h14v4a5 5 0 0 1-5 5h-4a5 5 0 0 1-5-5z"/><path d="M9 13v4M15 13v4M8 21h8"/></svg>,
    b4: <svg {...p}><path d="M20 14a8 8 0 1 1-9.5-9 6 6 0 0 0 9.5 9z"/></svg>,
    b5: <svg {...p}><rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/></svg>,
    b6: <svg {...p}><path d="M13 3 4 14h7l-1 7 9-11h-7z"/></svg>,
    b7: <svg {...p}><path d="M3 17l3-9 3 5 3-8 3 8 3-5 3 9z"/><path d="M4 20h16"/></svg>,
    b8: <svg {...p}><path d="M12 16V5M8 9l4-4 4 4"/><path d="M5 19h14"/></svg>,
    b9: <svg {...p}><circle cx="12" cy="9" r="5"/><path d="M9 9h6M12 6v6"/><path d="M5 21c1.5-3 4-4.5 7-4.5S17.5 18 19 21"/></svg>,
    b10:<svg {...p}><rect x="3" y="7" width="18" height="13" rx="3"/><circle cx="12" cy="13" r="3.5"/><path d="M8 7l1.5-3h5L16 7"/></svg>,
    b11:<svg {...p}><rect x="3" y="4" width="18" height="17" rx="2.5"/><path d="M3 9h18M8 2v4M16 2v4"/><path d="M9 14l2 2 4-4"/></svg>,
    b12:<svg {...p}><path d="M12 2c2 3 5 4 5 8a5 5 0 0 1-10 0c0-1.5.6-2.5 1.4-3.3C8.6 7 9 9 12 9c0-2-1-4 0-7z"/></svg>,
    b13:<svg {...p}><path d="M3 8l4 3 5-7 5 7 4-3-2 12H5z"/><path d="M5 20h14"/></svg>,
    b14:<svg {...p}><path d="M12 2c1.5 3 4.5 4 4.5 8a4.5 4.5 0 0 1-9 0c0-2 1-3 2-4 .5 2 1 3 2.5 3 0-2-1-4 0-7z"/><path d="M12 22v-3"/></svg>,
    b15:<svg {...p}><path d="M4 20V7l8-4 8 4v13"/><path d="M9 20v-6h6v6"/><path d="M12 3v4"/></svg>,
    b16:<svg {...p}><path d="M5 3h11l3 3v15H5z"/><path d="M9 9h7M9 13h7M9 17h4"/></svg>,
    b17:<svg {...p}><path d="M18 4h3v3M3 7c5 0 7 10 12 10h3M18 14h3v3M3 17c4 0 6-3 8-6"/></svg>,
    b18:<svg {...p}><circle cx="12" cy="13" r="8"/><path d="M12 13V9M12 13l3 2M9 2h6"/></svg>,
    b19:<svg {...p}><circle cx="12" cy="9" r="4"/><path d="M5 20c1.5-3.5 4-5 7-5s5.5 1.5 7 5"/></svg>,
    b20:<svg {...p}><path d="M4 7h16l-1.5 12h-13z"/><path d="M9 7V5h6v2M9 11v4M15 11v4"/></svg>,
    b21:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/></svg>,
    b22:<svg {...p}><path d="M5 4h14v4a5 5 0 0 1-5 5h-4a5 5 0 0 1-5-5z"/><path d="M9 13v4M15 13v4M8 21h8"/></svg>,
    b23:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></svg>,
    b24:<svg {...p}><path d="M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z"/><path d="M9 4v16"/></svg>,
    b25:<svg {...p}><path d="M12 3l8 4-8 4-8-4z"/><path d="M4 11l8 4 8-4M4 15l8 4 8-4"/></svg>,
    b26:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>,
    b27:<svg {...p}><path d="M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5z"/></svg>,
    b28:<svg {...p}><path d="M4 18l5-5 3 3 8-8"/><path d="M16 8h4v4"/></svg>,
    mystery:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.5 1.5c0 1.6-2 2-2 3.2"/><path d="M12 17.5h.01"/></svg>,
  };
  return glyphs[id] || <svg {...p}><circle cx="12" cy="12" r="8"/></svg>;
}

// ── Profile characters (selectable avatars) — bold ink line-art on a colored ring ──
const AVATARS = [
  { id: "bob",      color: "#60a5fa" },
  { id: "smiley",   color: "#f59e0b" },
  { id: "curly",    color: "#ef4444" },
  { id: "freckles", color: "#ec4899" },
  { id: "cap",      color: "#22c55e" },
  { id: "bun",      color: "#8b5cf6" },
  { id: "bot",      color: "#0ea5e9" },
  { id: "specs",    color: "#14b8a6" },
];
function AvatarGlyph({ id, size = 22, color = "#15212e" }) {
  const p = { width: size, height: size, viewBox: "0 0 48 48", fill: "none", stroke: color, strokeWidth: 2.3, strokeLinecap: "round", strokeLinejoin: "round" };
  const dot = (cx, cy, r = 2.1) => <circle cx={cx} cy={cy} r={r} fill={color} stroke="none" />;
  const g = {
    bob: <svg {...p}>
      <path d="M10 24C10 9 38 9 38 24c-1-4-3-6-5-7-2 2-4 3-9 3s-7-1-9-3c-2 1-4 3-5 7z" fill={color} stroke="none"/>
      <path d="M10 23q-2 9 3 14M38 23q2 9-3 14"/>
      <path d="M15 23l5 1M33 23l-5 1"/>
      {dot(19, 27)}{dot(29, 27)}
      <path d="M20 33q4 3 8 0"/>
    </svg>,
    smiley: <svg {...p}>
      <path d="M22 12q2-5 4 0"/>
      {dot(18, 24)}{dot(30, 24)}
      <path d="M14 24q1-3 4-1M30 23q3-2 4 1"/>
      <path d="M16 30q8 9 16 0"/>
    </svg>,
    curly: <svg {...p}>
      <circle cx="13" cy="15" r="4.5"/><circle cx="20" cy="11" r="4.5"/><circle cx="28" cy="11" r="4.5"/><circle cx="35" cy="15" r="4.5"/>
      {dot(19, 27)}{dot(29, 27)}
      <path d="M18 32q6 5 12 0"/>
    </svg>,
    freckles: <svg {...p}>
      <path d="M21 13q3-5 6 0"/>
      {dot(18, 23)}{dot(30, 23)}
      {dot(13, 28, 0.9)}{dot(16, 30, 0.9)}{dot(13, 31, 0.9)}
      {dot(35, 28, 0.9)}{dot(32, 30, 0.9)}{dot(35, 31, 0.9)}
      <path d="M16 30q8 10 16 0"/>
    </svg>,
    cap: <svg {...p}>
      <path d="M9 20C12 8 36 8 39 20Z" fill={color} stroke="none"/>
      <path d="M37 20l8 2q-4 3-8 1z" fill={color} stroke="none"/>
      {dot(18, 28)}{dot(30, 28)}
      <path d="M19 33q5 3 10 0"/>
    </svg>,
    bun: <svg {...p}>
      <circle cx="24" cy="9" r="5"/>
      <path d="M13 21q11-9 22 0"/>
      <path d="M13 21q-2 9 2 14M35 21q2 9-2 14"/>
      {dot(19, 27)}{dot(29, 27)}
      <path d="M20 32q4 3 8 0"/>
    </svg>,
    bot: <svg {...p}>
      <rect x="11" y="15" width="26" height="23" rx="6"/>
      <path d="M24 15V9"/>{dot(24, 7, 2)}
      <path d="M11 24H8M37 24h3"/>
      {dot(18, 26, 2.4)}{dot(30, 26, 2.4)}
      <path d="M18 33h12"/>
    </svg>,
    specs: <svg {...p}>
      <path d="M10 17C15 8 33 8 38 16q-9-5-22-1z" fill={color} stroke="none"/>
      <circle cx="18" cy="27" r="5.5"/><circle cx="31" cy="27" r="5.5"/>
      <path d="M23.5 26h2M12.5 25l-3-1"/>
      {dot(18, 27, 1.6)}{dot(31, 27, 1.6)}
      <path d="M20 36q4 2 8 0"/>
    </svg>,
  };
  return g[id] || g.smiley;
}

// ── Input / Select helpers ──
function Input({ T, style = {}, ...props }) {
  return <input style={{ padding: "10px 12px", borderRadius: 10, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13, ...style }} {...props} />;
}
function Btn({ col, variant = "primary", style = {}, children, ...props }) {
  const styles = {
    primary: { background: col.primary, color: "#fff", border: "none", boxShadow: "var(--sh-sm)" },
    secondary: { background: "transparent", color: col.primary, border: `1px solid ${col.primary}` },
    ghost: { background: "transparent", color: "inherit", border: "1px solid #e2e8f033" },
  };
  return <button style={{ minHeight: variant === "primary" ? 48 : 44, padding: "12px 20px", borderRadius: 10, cursor: "pointer", fontSize: 15, fontWeight: 600, ...styles[variant], ...style }} {...props}>{children}</button>;
}

// ============================================================
// HOME PAGE
// ============================================================
function HomePage({ sets, testEvents, streak, col, isDark, T, navigate, tr, onQuick5 }) {
  const daysUntil = (dateStr) => {
    const d = new Date(dateStr); d.setHours(0, 0, 0, 0);
    const now = new Date(); now.setHours(0, 0, 0, 0);
    return Math.round((d - now) / 86400000);
  };
  const future = testEvents
    .map(e => ({ ...e, days: daysUntil(e.date) }))
    .filter(e => e.days >= 0)
    .sort((a, b) => a.days - b.days);
  const nearest = future[0] || null;
  const whenText = (d) => d === 0 ? "Today" : d === 1 ? "Tomorrow" : `In ${d} days`;

  const activities = [
    { label: "Study Flashcards", id: "library",  accent: "#60a5fa" },
    { label: "AI Tutor",         id: "tutor",     accent: "#c084fc" },
    { label: "Calendar",         id: "calendar",  accent: "#f97316" },
    { label: "Resource Bin",     id: "bin",       accent: "#34d399" },
  ];

  return (
    <div style={{ padding: 24, maxWidth: 820, margin: "0 auto" }}>
      {/* Hero */}
      <div style={{ background: `linear-gradient(135deg, ${col.primary}, ${col.primary}aa)`, borderRadius: 20, padding: "28px 28px", color: "#fff", marginBottom: 32, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 16, boxShadow: "var(--sh-md)" }}>
        <div style={{ fontSize: 26, fontWeight: 800 }}>{tr("Welcome back!")}</div>
        <div style={{ flexShrink: 0, background: "rgba(255,255,255,0.15)", border: "1px solid rgba(255,255,255,0.4)", borderRadius: 18, padding: "14px 22px", display: "flex", flexDirection: "column", alignItems: "center", gap: 4, minWidth: 92 }}>
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2c1.2 3.5 4.6 4.9 4.6 8.6a4.6 4.6 0 1 1-9.2 0c0-2 .9-3.4 2.1-4.5.5 2.2 1.3 3.2 2.9 3.4C13 7 11.5 5 12 2z" />
          </svg>
          <div style={{ fontSize: 13, fontWeight: 700, opacity: 0.95 }}>{streak} {tr("day streak")}</div>
        </div>
      </div>

      {/* Activities */}
      <div style={{ marginBottom: 24 }}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>{tr("Activities")}</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 16 }}>
          {activities.map((a, i) => (
            <button key={a.id} onClick={() => navigate(a.id)} className="card lift rise" style={{
              padding: "20px 12px", background: T.surface, borderRadius: 16,
              textAlign: "center", animationDelay: `${i * 45}ms`,
            }}>
              <div style={{ width: 44, height: 44, borderRadius: 13, margin: "0 auto 10px", display: "flex", alignItems: "center", justifyContent: "center", background: a.accent + "1f" }}>
                <NavIcon id={a.id} col={{ primary: a.accent }} active />
              </div>
              <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}>{a.label}</div>
            </button>
          ))}
        </div>
      </div>

      {/* Quick 5 — one-tap adaptive burst */}
      <button onClick={onQuick5} className="lift" style={{ width: "100%", textAlign: "left", cursor: "pointer", border: "none", borderRadius: 18, padding: "18px 22px", color: "#fff", background: `linear-gradient(135deg, ${col.primary}, ${col.primary}cc)`, boxShadow: "var(--sh-md)", display: "flex", alignItems: "center", gap: 14, marginBottom: 32 }}>
        <div style={{ width: 48, height: 48, borderRadius: 14, background: "rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          <svg width="26" height="26" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7z" /></svg>
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 18, fontWeight: 800 }}>Quick 5</div>
          <div style={{ fontSize: 12.5, opacity: 0.9 }}>A 5-question burst on what you're still learning</div>
        </div>
        <svg width="20" height="20" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.9, flexShrink: 0 }}><path d="M7 4l6 6-6 6" /></svg>
      </button>

      {/* Next test reminder — or your study sets if no test is coming up */}
      <div style={{ marginBottom: 8 }}>
        {nearest ? (
          <div className="card rise" style={{ background: T.surface, borderRadius: 18, padding: 18, borderLeft: `5px solid ${nearest.color || col.primary}`, display: "flex", alignItems: "center", gap: 16, boxShadow: "var(--sh-md)" }}>
            <div style={{ width: 56, height: 56, borderRadius: 15, flexShrink: 0, background: (nearest.color || col.primary) + "1f", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
              {nearest.days === 0 ? (
                <div style={{ fontSize: 13, fontWeight: 800, color: "#ef4444" }}>Today</div>
              ) : (<>
                <div style={{ fontSize: 22, fontWeight: 800, lineHeight: 1, color: nearest.days <= 1 ? "#ef4444" : nearest.days <= 3 ? "#f97316" : col.primary }}>{nearest.days}</div>
                <div style={{ fontSize: 9, fontWeight: 700, color: T.textMuted, letterSpacing: "0.05em" }}>{nearest.days === 1 ? "DAY" : "DAYS"}</div>
              </>)}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 11, color: T.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em" }}>Your next test</div>
              <div style={{ fontSize: 17, fontWeight: 800, color: T.text }}>{nearest.title}</div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>{whenText(nearest.days)} · {nearest.date}{nearest.days <= 1 ? " — time to study!" : ""}</div>
            </div>
            <Btn col={col} onClick={() => navigate("calendar")} style={{ flexShrink: 0 }}>View</Btn>
          </div>
        ) : (
          <>
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ color: T.text }}>{tr("Your Study Sets")}</span>
              <button onClick={() => navigate("library")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{tr("View all")}</button>
            </div>
            {sets.length > 0 ? (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 16 }}>
                {sets.slice(0, 3).map((s, i) => (
                  <div key={s.id} className="card lift rise" onClick={() => navigate("library")} style={{ background: T.surface, borderRadius: 16, padding: 16, animationDelay: `${i * 45}ms` }}>
                    <div style={{ width: 32, height: 5, background: s.color, borderRadius: 3, marginBottom: 10 }} />
                    <div style={{ fontWeight: 600, fontSize: 13, color: T.text }}>{s.title}</div>
                    <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{s.cards.length} cards</div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="card" style={{ background: T.surface, borderRadius: 16, padding: 20, fontSize: 13, color: T.textMuted, textAlign: "center" }}>
                No study sets yet — add some from Explore or the Resource Bin.
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ============================================================
// LIBRARY PAGE
// ============================================================
function LibraryPage({ sets, setSets, col, isDark, T, navigate, setActiveSet, setStudyMode, addNotification }) {
  const [search, setSearch] = useState("");
  const [section, setSection] = useState("flashcards");

  const sections = [
    { id: "flashcards", label: "Flashcards", desc: "Flip through cards and rate how well you know each one." },
    { id: "test",       label: "Tests",      desc: "A multiple-choice test — questions and answers are shuffled every attempt." },
    { id: "match",      label: "Match",      desc: "Race the clock to pair every term with its definition." },
    { id: "learn",      label: "Learn",      desc: "Type each definition from memory to lock it in." },
  ];
  const active = sections.find(s => s.id === section);

  const filtered = sets.filter(s => s.title.toLowerCase().includes(search.toLowerCase()) || s.subject?.toLowerCase().includes(search.toLowerCase()));

  const startStudy = (set) => { setActiveSet(set); setStudyMode(section); navigate("study"); };

  return (
    <div style={{ padding: 24, maxWidth: 820, margin: "0 auto" }}>
      <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
        <Input T={T} value={search} onChange={e => setSearch(e.target.value)} placeholder="Search sets..." style={{ flex: 1 }} />
        <Btn col={col} onClick={() => navigate("createSet")}>+ New Set</Btn>
      </div>

      {/* Study-mode sections */}
      <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
        {sections.map(sec => (
          <button key={sec.id} onClick={() => setSection(sec.id)} style={{
            padding: "8px 16px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600,
            background: section === sec.id ? col.primary : (isDark ? col.primary + "22" : T.surface2),
            color: section === sec.id ? "#fff" : T.text, transition: "all 0.15s",
          }}>{sec.label}</button>
        ))}
      </div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 18 }}>{active.desc}</div>

      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {filtered.map((s, i) => {
          const mastPct = Math.round((s.cards.filter(c => c.confidence >= 2).length / s.cards.length) * 100);
          return (
            <div key={s.id} className="card rise" style={{ background: T.surface, borderRadius: 16, padding: "16px 16px 16px 20px", position: "relative", overflow: "hidden", animationDelay: `${i * 45}ms` }}>
              <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 5, background: s.color }} />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10 }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15, color: T.text }}>{s.title}</div>
                  <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>{s.cards.length} cards — {s.folder} — {s.subject}</div>
                </div>
                <div style={{ fontSize: 13, color: "#16a34a", fontWeight: 700 }}>{mastPct}%</div>
              </div>
              <div style={{ background: isDark ? "#ffffff14" : "#eef2f7", borderRadius: 6, height: 6, marginBottom: 14 }}>
                <div style={{ width: `${mastPct}%`, background: "#16a34a", height: 6, borderRadius: 6, transition: "width 0.4s" }} />
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <Btn col={col} onClick={() => startStudy(s)} style={{ padding: "8px 18px" }}>Start {active.label}</Btn>
                <button onClick={() => { setSets(prev => prev.filter(x => x.id !== s.id)); addNotification("Set deleted"); }} style={{ marginLeft: "auto", padding: "8px 14px", background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", border: "none", borderRadius: 10, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>Delete</button>
              </div>
            </div>
          );
        })}
        {filtered.length === 0 && <EmptyState T={T} col={col} title="No sets here yet" hint="Create one, or build a deck from the Resource Bin or your notes." />}
      </div>
    </div>
  );
}

// ============================================================
// CREATE SET PAGE
// ============================================================
function CreateSetPage({ sets, setSets, col, isDark, T, navigate, earnBadge, addNotification }) {
  const [title, setTitle] = useState("");
  const [subject, setSubject] = useState("Science");
  const [folder, setFolder] = useState("");
  const [color, setColor] = useState("#60a5fa");
  const [cards, setCards] = useState([{ term: "", def: "" }, { term: "", def: "" }]);

  const save = () => {
    if (!title.trim() || cards.filter(c => c.term.trim()).length === 0) { addNotification("Add a title and at least one card!"); return; }
    const newSet = {
      id: "s" + Date.now(), title, subject, folder, color,
      cards: cards.filter(c => c.term.trim()).map((c, i) => ({ ...c, id: "c" + Date.now() + i, confidence: 0 }))
    };
    setSets(prev => [...prev, newSet]);
    earnBadge("b1");
    if (sets.length >= 4) earnBadge("b5");
    addNotification("Set created! +15 XP");
    navigate("library");
  };

  const selStyle = { padding: "9px 12px", borderRadius: 9, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13 };

  return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto" }}>
      <div style={{ fontWeight: 800, fontSize: 20, marginBottom: 20, color: T.text }}>Create New Set</div>
      <div style={{ background: T.surface, borderRadius: 14, padding: 20, border: `1px solid ${T.border}`, marginBottom: 14 }}>
        <Input T={T} value={title} onChange={e => setTitle(e.target.value)} placeholder="Set title..." style={{ width: "100%", marginBottom: 12, fontWeight: 600, fontSize: 15 }} />
        <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
          <select value={subject} onChange={e => setSubject(e.target.value)} style={{ ...selStyle, flex: 1 }}>
            {["Math", "Science", "Social Studies", "Reading & Writing", "Health & Fitness", "Other"].map(s => <option key={s}>{s}</option>)}
          </select>
          <Input T={T} value={folder} onChange={e => setFolder(e.target.value)} placeholder="Folder" style={{ flex: 1 }} />
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {["#60a5fa", "#4ade80", "#f97316", "#c084fc", "#fb7185", "#34d399"].map(c => (
            <button key={c} onClick={() => setColor(c)} style={{ width: 28, height: 28, borderRadius: "50%", background: c, border: color === c ? "3px solid #1e293b" : "2px solid transparent", cursor: "pointer" }} />
          ))}
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
        {cards.map((card, i) => (
          <div key={i} style={{ background: T.surface, borderRadius: 12, padding: 12, border: `1px solid ${T.border}`, display: "flex", gap: 10, alignItems: "center" }}>
            <div style={{ width: 22, height: 22, background: isDark ? col.primary + "33" : col.light, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: col.primary, flexShrink: 0 }}>{i + 1}</div>
            <Input T={T} value={card.term} onChange={e => setCards(prev => prev.map((c, j) => j === i ? { ...c, term: e.target.value } : c))} placeholder="Term" style={{ flex: 1 }} />
            <Input T={T} value={card.def} onChange={e => setCards(prev => prev.map((c, j) => j === i ? { ...c, def: e.target.value } : c))} placeholder="Definition" style={{ flex: 2 }} />
            {cards.length > 1 && <button onClick={() => setCards(prev => prev.filter((_, j) => j !== i))} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 16, flexShrink: 0 }}>x</button>}
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 10 }}>
        <button onClick={() => setCards(prev => [...prev, { term: "", def: "" }])} style={{ flex: 1, padding: 10, background: T.surface2, border: `1px dashed ${T.border}`, borderRadius: 10, cursor: "pointer", fontSize: 13, color: T.textMuted }}>+ Add Card</button>
        <Btn col={col} onClick={save} style={{ flex: 1, padding: 10 }}>Save Set</Btn>
      </div>
    </div>
  );
}

// ============================================================
// STUDY PAGE
// ============================================================
function StudyPage({ set, mode, col, isDark, T, navigate, setSets, addXP, earnBadge, soundOn, addNotification }) {
  return (
    <div style={{ padding: 20, maxWidth: 720, margin: "0 auto" }}>
      <button onClick={() => navigate("library")} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 13, fontWeight: 600, marginBottom: 16, display: "flex", alignItems: "center", gap: 6 }}>
        <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><polyline points="10,2 4,7 10,12"/></svg>
        Back to Library
      </button>
      <div style={{ fontWeight: 700, fontSize: 17, marginBottom: 2, color: T.text }}>{set.title}</div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 18 }}>{set.cards.length} cards — {{ flashcards: "Flashcards", test: "Test", match: "Match", learn: "Learn" }[mode] || mode}</div>
      {mode === "flashcards" && <FlashcardMode set={set} setSets={setSets} addXP={addXP} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
      {mode === "test"       && <QuizMode set={set} setSets={setSets} addXP={addXP} earnBadge={earnBadge} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
      {mode === "match"      && <MatchMode set={set} addXP={addXP} earnBadge={earnBadge} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
      {mode === "learn"      && <LearnMode set={set} setSets={setSets} addXP={addXP} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
    </div>
  );
}

function FlashcardMode({ set, setSets, addXP, col, isDark, T, soundOn, addNotification }) {
  const [idx, setIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [shuffled, setShuffled] = useState([...set.cards]);
  const card = shuffled[idx];

  const mark = (confidence) => {
    setSets(prev => prev.map(s => s.id === set.id ? { ...s, cards: s.cards.map(c => c.id === card.id ? { ...c, confidence } : c) } : s));
    addXP(confidence >= 2 ? 5 : 2);
    if (soundOn) playSound(confidence >= 2 ? "correct" : "click");
    setFlipped(false);
    setTimeout(() => setIdx(i => (i + 1) % shuffled.length), 180);
  };

  return (
    <div>
      <div style={{ background: T.border, borderRadius: 6, height: 4, marginBottom: 16 }}>
        <div style={{ width: `${(idx / shuffled.length) * 100}%`, background: col.primary, height: 4, borderRadius: 6, transition: "width 0.3s" }} />
      </div>
      <div style={{ fontSize: 12, color: T.textMuted, textAlign: "center", marginBottom: 16 }}>{idx + 1} / {shuffled.length}</div>

      {/* True 3D flip */}
      <div className="flip-scene" style={{ marginBottom: 16 }}>
        <div className={`flip-card${flipped ? " is-flipped" : ""}`} onClick={() => { setFlipped(!flipped); if (soundOn) playSound("flip"); }}
          style={{ minHeight: 240, cursor: "pointer" }}>
          {/* Front — prompt */}
          <div className="flip-face" style={{ background: T.surface, borderRadius: 24, padding: "48px 32px", boxShadow: "var(--sh-lg)", borderTop: `4px solid ${set.color || col.primary}` }}>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 10, color: card.type === "tf" ? "#d97706" : T.textMuted, marginBottom: 10, textTransform: "uppercase", letterSpacing: "0.12em", fontWeight: 700 }}>{card.type === "tf" ? "True or False?" : card.type === "q" ? "Question" : "Term"}</div>
              <div style={{ fontSize: 24, fontWeight: 700, lineHeight: 1.4, color: T.text }}>{mathify(card.term)}</div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 16 }}>Tap to flip</div>
            </div>
          </div>
          {/* Back — answer */}
          <div className="flip-face flip-back" style={{ background: isDark ? col.primary + "1f" : col.light, borderRadius: 24, padding: "44px 32px", boxShadow: "var(--sh-lg)", borderTop: `4px solid ${col.primary}` }}>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 10, color: col.primary, marginBottom: 10, textTransform: "uppercase", letterSpacing: "0.12em", fontWeight: 700 }}>{card.type === "tf" || card.type === "q" ? "Answer" : "Definition"}</div>
              <div style={{ fontSize: card.type === "tf" ? 26 : 19, fontWeight: card.type === "tf" ? 800 : 600, lineHeight: 1.5, color: card.type === "tf" ? (/^\s*t/i.test(card.def) ? "#16a34a" : "#ef4444") : T.text }}>{mathify(card.def)}</div>
              {card.note && <div style={{ fontSize: 13, color: T.textMuted, marginTop: 12, lineHeight: 1.5 }}>{mathify(card.note)}</div>}
            </div>
          </div>
        </div>
      </div>

      {flipped && (
        <div style={{ display: "flex", gap: 8 }}>
          {[
            { label: "Didn't know", confidence: 0, bg: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444" },
            { label: "Almost",      confidence: 1, bg: isDark ? "#ca8a0422" : "#fefce8", color: "#ca8a04" },
            { label: "Got it",      confidence: 2, bg: isDark ? "#16a34a22" : "#f0fdf4", color: "#16a34a" },
          ].map(opt => (
            <button key={opt.label} onClick={() => mark(opt.confidence)} style={{ flex: 1, padding: 14, background: opt.bg, color: opt.color, border: "none", borderRadius: 14, cursor: "pointer", fontWeight: 700, fontSize: 13, boxShadow: "var(--sh-sm)" }}>{opt.label}</button>
          ))}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button onClick={() => { setIdx(i => Math.max(0, i - 1)); setFlipped(false); }} style={{ flex: 1, padding: 11, background: T.surface2, border: "none", borderRadius: 10, cursor: "pointer", color: T.text, fontSize: 13, fontWeight: 600, boxShadow: "var(--sh-sm)" }}>Prev</button>
        <button onClick={() => { setShuffled(arr => [...arr].sort(() => Math.random() - 0.5)); setIdx(0); setFlipped(false); addNotification("Cards shuffled!"); }} style={{ flex: 1, padding: 11, background: T.surface2, border: "none", borderRadius: 10, cursor: "pointer", color: T.text, fontSize: 13, fontWeight: 600, boxShadow: "var(--sh-sm)" }}>Shuffle</button>
        <button onClick={() => { setIdx(i => (i + 1) % shuffled.length); setFlipped(false); }} style={{ flex: 1, padding: 11, background: T.surface2, border: "none", borderRadius: 10, cursor: "pointer", color: T.text, fontSize: 13, fontWeight: 600, boxShadow: "var(--sh-sm)" }}>Next</button>
      </div>
    </div>
  );
}

function QuizMode({ set, setSets, addXP, earnBadge, col, isDark, T, soundOn, addNotification }) {
  const tfVal = (s) => /^\s*t(rue)?\b/i.test(String(s || "")) ? "True" : "False";

  // Fallback distractors: other cards' answers from this set (used if AI is unavailable).
  const localWrong = (card) => {
    const pool = set.cards.filter(c => c.id !== card.id && c.type !== "tf");
    return pool.sort(() => Math.random() - 0.5).slice(0, 3).map(c => c.def);
  };

  // Build the question list, using AI-written wrong answers where we have them.
  const assemble = (wrongMap) => {
    const qs = set.cards.map(card => {
      if (card.type === "tf") {
        return { card, kind: "tf", opts: ["True", "False"], answer: tfVal(card.def), prompt: "True or False:" };
      }
      const correct = String(card.def).trim();
      let wrong = ((wrongMap && wrongMap[card.term]) || [])
        .map(w => String(w).trim())
        .filter(w => w && w.toLowerCase() !== correct.toLowerCase());
      if (wrong.length < 3) wrong = [...wrong, ...localWrong(card)];
      const opts = [...new Set([...wrong.slice(0, 3), card.def])].sort(() => Math.random() - 0.5);
      return { card, kind: "mcq", opts, answer: card.def, prompt: card.type === "q" ? "Answer:" : "What is the definition of:" };
    });
    // Adaptive: shuffle, then bring the cards you're still learning (low confidence) to the front.
    return qs.sort(() => Math.random() - 0.5).sort((a, b) => (a.card.confidence || 0) - (b.card.confidence || 0));
  };

  const [questions, setQuestions] = useState(null); // null while the quiz is being written
  useEffect(() => {
    let alive = true;
    (async () => {
      const mcq = set.cards.filter(c => c.type !== "tf");
      let wrongMap = null;
      if (mcq.length >= 2) {
        try {
          const listing = mcq.slice(0, 20).map(c => `TERM: ${c.term}\nCORRECT ANSWER: ${c.def}`).join("\n\n");
          const raw = await callAI(
            'You write challenging multiple-choice distractors for a student quiz. For each item, write exactly 3 WRONG answers that are genuinely tricky: same topic, same style and similar length as the correct answer, using commonly-confused concepts, near-misses, and plausible-sounding errors — but each one must be unambiguously incorrect. Never restate, paraphrase, or partially include the correct answer. Return ONLY a JSON array like [{"term":"...","wrong":["...","...","..."]}] with one entry per item, no other text.',
            listing, 2400
          );
          const arr = JSON.parse(raw.replace(/```json|```/g, "").trim());
          wrongMap = {};
          (arr || []).forEach(o => { if (o && o.term && Array.isArray(o.wrong)) wrongMap[o.term] = o.wrong; });
        } catch (e) { wrongMap = null; } // AI unavailable — fall back to same-set answers silently
      }
      if (alive) setQuestions(assemble(wrongMap));
    })();
    return () => { alive = false; };
  }, []);

  const [qi, setQi] = useState(0);
  const [selected, setSelected] = useState(null);
  const [score, setScore] = useState(0);
  const [done, setDone] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [explanation, setExplanation] = useState("");

  const q = questions ? questions[qi] : null;

  // Adaptive tracking: strengthen cards you get right, reset the ones you miss so they come back sooner.
  const updateConfidence = (card, correct) => {
    if (!setSets) return;
    // Match by card id across every set, so mixed sessions (like Quick 5) update the real cards too.
    setSets(prev => prev.map(s => ({ ...s, cards: s.cards.map(c => c.id === card.id ? { ...c, confidence: correct ? Math.min(2, (c.confidence || 0) + 1) : 0 } : c) })));
  };

  const explainWhy = async () => {
    if (explaining || explanation) return;
    setExplaining(true);
    try {
      const text = await callAI(
        "You are a supportive tutor. In 2-3 short sentences, explain clearly WHY the student's answer is wrong and why the correct answer is right. Be specific and encouraging. Plain text with real math symbols, no markdown.",
        `Question: ${q.card.term}\nStudent's answer: ${selected}\nCorrect answer: ${q.answer}${q.card.note ? `\nContext: ${q.card.note}` : ""}`,
        300
      );
      setExplanation(cleanTutor(text) || "");
    } catch { setExplanation("Couldn't load an explanation right now — check your connection."); }
    setExplaining(false);
  };

  // Move to the next question (or finish). bonus = 1 when arriving from a just-correct answer.
  const goNext = (bonus) => {
    if (qi + 1 >= questions.length) {
      setDone(true);
      const finalScore = score + bonus;
      if (soundOn) playSound("complete");
      if (finalScore === questions.length) earnBadge("b3");
      if (finalScore / questions.length >= 0.8) earnBadge("b22");
    } else { setQi(i => i + 1); setSelected(null); setExplanation(""); setExplaining(false); }
  };

  const choose = (opt) => {
    if (selected) return;
    setSelected(opt);
    const correct = opt === q.answer;
    updateConfidence(q.card, correct);
    if (correct) {
      setScore(s => s + 1); if (soundOn) playSound("correct"); addXP(10); if (q.kind === "tf") earnBadge("b21");
      setTimeout(() => goNext(1), 900);
    } else {
      // Wrong: no auto-advance. Read the answer, ask for an explanation, move on when ready.
      if (soundOn) playSound("wrong");
    }
  };

  if (!questions) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 16, fontWeight: 800, color: T.text, marginBottom: 8 }}>Writing your quiz…</div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 16 }}>Coming up with tricky answer choices.</div>
      <div style={{ display: "flex", gap: 5, justifyContent: "center" }}>
        {[0, 1, 2].map(d => <span key={d} style={{ width: 7, height: 7, borderRadius: "50%", background: col.primary, animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />)}
      </div>
    </div>
  );

  if (done) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 24, fontWeight: 800, color: T.text }}>{score}/{questions.length}</div>
      <div style={{ color: T.textMuted, marginTop: 6 }}>{score === questions.length ? "Perfect score!" : "Keep practicing! Missed cards will come back sooner next time."}</div>
      <Btn col={col} onClick={() => { setQi(0); setSelected(null); setScore(0); setDone(false); setExplanation(""); setExplaining(false); }} style={{ marginTop: 20 }}>Try Again</Btn>
    </div>
  );

  const isTF = q.kind === "tf";
  const isWrong = selected && selected !== q.answer;
  return (
    <div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 8 }}>{qi + 1} / {questions.length} — Score: {score}</div>
      <div style={{ background: T.surface, borderRadius: 16, padding: 22, border: `1px solid ${T.border}`, marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: isTF ? "#d97706" : T.textMuted, marginBottom: 6, fontWeight: isTF ? 700 : 400, textTransform: isTF ? "uppercase" : "none", letterSpacing: isTF ? "0.06em" : "0" }}>{q.prompt}</div>
        <div style={{ fontSize: 20, fontWeight: 700, color: T.text }}>{mathify(q.card.term)}</div>
      </div>
      <div style={{ display: "flex", flexDirection: isTF ? "row" : "column", gap: 12 }}>
        {q.opts.map((opt, i) => {
          let bg = T.surface, border = T.border, color = T.text;
          if (selected) {
            if (opt === q.answer) { bg = isDark ? "#16a34a22" : "#f0fdf4"; border = "#16a34a"; color = "#16a34a"; }
            else if (opt === selected) { bg = isDark ? "#ef444422" : "#fef2f2"; border = "#ef4444"; color = "#ef4444"; }
          }
          return (
            <button key={i} onClick={() => choose(opt)} style={{ flex: isTF ? 1 : "none", minHeight: 48, padding: isTF ? "18px 16px" : "14px 16px", background: bg, border: `2px solid ${border}`, borderRadius: 12, cursor: "pointer", textAlign: isTF ? "center" : "left", fontSize: isTF ? 18 : 16, lineHeight: 1.5, fontWeight: isTF || (selected && opt === q.answer) ? 700 : 400, color, transition: "all 0.15s" }}>
              {isTF ? opt : `${String.fromCharCode(65 + i)}. ${mathify(opt)}`}
            </button>
          );
        })}
      </div>
      {selected && q.card.note && (
        <div style={{ marginTop: 12, background: isDark ? col.primary + "14" : col.light, borderRadius: 10, padding: "10px 14px", fontSize: 12, color: T.text }}>
          <strong style={{ color: col.primary }}>Why:</strong> {mathify(q.card.note)}
        </div>
      )}
      {isWrong && (
        <div style={{ marginTop: 10 }}>
          {!explanation && !explaining && (
            <button onClick={explainWhy} style={{ padding: "10px 16px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 700 }}>Explain why I got this wrong</button>
          )}
          {explaining && <div style={{ fontSize: 12, color: T.textMuted, display: "flex", gap: 5, alignItems: "center" }}>Thinking{[0, 1, 2].map(d => <span key={d} style={{ width: 5, height: 5, borderRadius: "50%", background: col.primary, display: "inline-block", animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />)}</div>}
          {explanation && (
            <div style={{ background: isDark ? "#ef444414" : "#fef2f2", borderRadius: 10, padding: "10px 14px", fontSize: 13, lineHeight: 1.6, color: T.text, whiteSpace: "pre-wrap" }}>{explanation}</div>
          )}
          <Btn col={col} onClick={() => goNext(0)} style={{ width: "100%", marginTop: 12 }}>{qi + 1 >= questions.length ? "Finish" : "Next question"}</Btn>
        </div>
      )}
    </div>
  );
}

function MatchMode({ set, addXP, earnBadge, col, isDark, T, soundOn, addNotification }) {
  const cards = set.cards.slice(0, 6);
  const [pairs] = useState(() => ({
    terms: cards.map((c, i) => ({ id: "t" + i, text: c.term, pairId: i, type: "term" })),
    defs: cards.map((c, i) => ({ id: "d" + i, text: c.def.substring(0, 55), pairId: i, type: "def" })).sort(() => Math.random() - 0.5),
  }));
  const [selected, setSelected] = useState(null);
  const [matched, setMatched] = useState([]);
  const [elapsed, setElapsed] = useState(0);
  const [running, setRunning] = useState(true);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setElapsed(s => s + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const select = (item) => {
    if (matched.includes(item.pairId)) return;
    if (!selected) { setSelected(item); return; }
    if (selected.id === item.id) { setSelected(null); return; }
    if (selected.pairId === item.pairId && selected.type !== item.type) {
      const nm = [...matched, item.pairId];
      setMatched(nm); setSelected(null); addXP(15); if (soundOn) playSound("correct");
      if (nm.length === cards.length) { setRunning(false); setDone(true); if (elapsed < 30) earnBadge("b6"); addNotification(`Match complete in ${elapsed}s!`); }
    } else { if (soundOn) playSound("wrong"); setSelected(null); }
  };

  const itemStyle = (item) => {
    const isMatched = matched.includes(item.pairId);
    const isSel = selected?.id === item.id;
    return {
      padding: "9px 11px", borderRadius: 10, cursor: "pointer", fontSize: 12, lineHeight: 1.4,
      background: isMatched ? (isDark ? "#16a34a22" : "#f0fdf4") : isSel ? (isDark ? col.primary + "33" : col.light) : T.surface,
      border: `2px solid ${isMatched ? "#16a34a" : isSel ? col.primary : T.border}`,
      color: isMatched ? "#16a34a" : isSel ? col.primary : T.text,
      transition: "all 0.15s", opacity: isMatched ? 0.6 : 1,
    };
  };

  if (done) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 22, fontWeight: 800, color: T.text }}>Matched all in {elapsed}s!</div>
      <div style={{ color: elapsed < 30 ? "#16a34a" : T.textMuted, marginTop: 4 }}>{elapsed < 30 ? "Speed Demon badge unlocked!" : "Great job!"}</div>
    </div>
  );

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12, fontSize: 13, color: T.textMuted }}>
        <span>Matched {matched.length}/{cards.length}</span>
        <span>{elapsed}s</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          <div style={{ fontSize: 10, color: T.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 2 }}>Terms</div>
          {pairs.terms.map(item => <div key={item.id} onClick={() => select(item)} style={itemStyle(item)}>{item.text}</div>)}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          <div style={{ fontSize: 10, color: T.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 2 }}>Definitions</div>
          {pairs.defs.map(item => <div key={item.id} onClick={() => select(item)} style={itemStyle(item)}>{item.text}</div>)}
        </div>
      </div>
    </div>
  );
}

function LearnMode({ set, setSets, addXP, col, isDark, T, soundOn, addNotification }) {
  const STOP = new Set("the a an and or of to in on for with that this these those is are was were be as by from at it its into their than then them they which who whose whom your you our can may will more most such very also using used use over under between within about across each both any all some many few".split(" "));
  const buildQuestion = (card, idx) => {
    const def = card.def || "";
    // Every other question is a fill-in-the-blank drawn from the definition; the rest are short-answer recall.
    if (idx % 2 === 1 && card.type !== "tf") {
      const words = def.split(/\s+/);
      const cands = words.map((w, i) => ({ i, clean: w.replace(/[^A-Za-z-]/g, "") })).filter(o => o.clean.length >= 4 && !STOP.has(o.clean.toLowerCase()));
      if (cands.length) {
        const pick = cands[Math.floor(cands.length / 2)];
        const prompt = words.map((w, i) => i === pick.i ? w.replace(pick.clean, "______") : w).join(" ");
        return { card, kind: "blank", prompt, answer: pick.clean, hint: card.term, label: "Fill in the blank" };
      }
    }
    return { card, kind: "recall", prompt: card.term, answer: def, label: card.type === "q" ? "Answer the question" : "Define this in your own words" };
  };
  const [questions] = useState(() => {
    const weak = set.cards.filter(c => (c.confidence || 0) < 2);
    const pool = (weak.length ? weak : set.cards).slice();
    pool.sort(() => Math.random() - 0.5).sort((a, b) => (a.confidence || 0) - (b.confidence || 0)); // weak first
    return pool.map((card, idx) => buildQuestion(card, idx));
  });
  const [qi, setQi] = useState(0);
  const [input, setInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState(null); // { verdict, feedback }

  if (!questions.length) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 20, fontWeight: 800, color: T.text }}>Nothing to study here yet.</div>
    </div>
  );
  if (qi >= questions.length) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 22, fontWeight: 800, color: T.text }}>Session complete! 🎉</div>
      <div style={{ color: T.textMuted, marginTop: 6 }}>Great work — the ones you missed will come back sooner next time.</div>
      <Btn col={col} onClick={() => { setQi(0); setInput(""); setResult(null); }} style={{ marginTop: 20 }}>Go again</Btn>
    </div>
  );

  const q = questions[qi];

  const applyResult = (verdict, feedback) => {
    setResult({ verdict, feedback });
    const up = verdict === "correct" ? 1 : verdict === "close" ? 0 : -99;
    setSets(prev => prev.map(s => s.id === set.id ? { ...s, cards: s.cards.map(c => c.id === q.card.id ? { ...c, confidence: verdict === "incorrect" ? 0 : Math.min(2, (c.confidence || 0) + (up > 0 ? 1 : 0)) } : c) } : s));
    if (verdict === "correct") { addXP(8); if (soundOn) playSound("correct"); }
    else if (soundOn) playSound(verdict === "close" ? "click" : "wrong");
  };

  const check = async () => {
    const ans = input.trim();
    if (!ans || checking) return;
    setChecking(true);
    try {
      const raw = await callAI(
        "You grade a student's study answer fairly, accepting paraphrases, synonyms, and minor typos. Respond with ONLY a JSON object: {\"verdict\":\"correct\"|\"close\"|\"incorrect\",\"feedback\":\"one short, encouraging sentence that explains why and names the key point if they missed it\"}. Use \"close\" for mostly-right-but-incomplete answers.",
        `Question: ${q.prompt}\nExpected answer: ${q.answer}\nStudent's answer: ${ans}`,
        220
      );
      const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
      const v = ["correct", "close", "incorrect"].includes(parsed.verdict) ? parsed.verdict : "close";
      applyResult(v, cleanTutor(parsed.feedback || ""));
    } catch {
      // Fallback: lenient keyword match if the grader is unavailable
      const a = ans.toLowerCase(), exp = String(q.answer).toLowerCase();
      const hit = q.kind === "blank" ? (a.includes(exp) || exp.includes(a)) : exp.split(" ").filter(w => w.length > 3).some(w => a.includes(w));
      applyResult(hit ? "correct" : "incorrect", hit ? "Nice — that matches the key idea." : `The expected answer was: ${q.answer}`);
    }
    setChecking(false);
  };

  const vColor = result ? (result.verdict === "correct" ? "#16a34a" : result.verdict === "close" ? "#d97706" : "#ef4444") : col.primary;
  const vBg = result ? (result.verdict === "correct" ? (isDark ? "#16a34a22" : "#f0fdf4") : result.verdict === "close" ? (isDark ? "#d9770622" : "#fffbeb") : (isDark ? "#ef444422" : "#fef2f2")) : T.surface;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={{ fontSize: 12, color: T.textMuted }}>{qi + 1} of {questions.length}</div>
        <div style={{ fontSize: 11, fontWeight: 700, color: col.primary, background: isDark ? col.primary + "22" : col.light, padding: "3px 10px", borderRadius: 20 }}>{q.label}</div>
      </div>
      <div style={{ background: T.surface, borderRadius: 16, padding: 24, border: `1px solid ${T.border}`, marginBottom: 14 }}>
        <div style={{ fontSize: q.kind === "blank" ? 18 : 22, fontWeight: 700, color: T.text, lineHeight: 1.5 }}>{mathify(q.prompt)}</div>
        {q.kind === "blank" && q.hint && <div style={{ fontSize: 12, color: T.textMuted, marginTop: 8 }}>Topic: {q.hint}</div>}
      </div>
      {result ? (
        <div>
          <div style={{ padding: 16, borderRadius: 12, background: vBg, color: vColor, marginBottom: 12, fontWeight: 600, lineHeight: 1.5 }}>
            {result.verdict === "correct" ? "Correct! " : result.verdict === "close" ? "Close! " : "Not quite. "}
            <span style={{ fontWeight: 400, fontSize: 13, color: T.text }}>{mathify(result.feedback)}</span>
            <div style={{ marginTop: 8, fontSize: 12, color: T.textMuted }}><strong style={{ color: T.text }}>Answer:</strong> {mathify(q.kind === "blank" ? q.answer : q.card.def)}</div>
          </div>
          <Btn col={col} onClick={() => { setInput(""); setResult(null); setQi(i => i + 1); }} style={{ width: "100%", padding: 12 }}>{qi + 1 >= questions.length ? "Finish" : "Next"}</Btn>
        </div>
      ) : (
        <div>
          <textarea value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); check(); } }} placeholder={q.kind === "blank" ? "Type the missing word..." : "Type your answer in your own words..."} style={{ width: "100%", height: 80, padding: 12, borderRadius: 12, border: `1px solid ${T.border}`, fontSize: 14, resize: "none", marginBottom: 10, background: T.inputBg, color: T.inputColor }} />
          <Btn col={col} onClick={check} style={{ width: "100%", padding: 12, opacity: input.trim() && !checking ? 1 : 0.5 }} disabled={!input.trim() || checking}>{checking ? "Checking…" : "Check answer"}</Btn>
        </div>
      )}
    </div>
  );
}

// ============================================================
// BIN PAGE
// ============================================================
// Recognize a file's kind (by extension, falling back to MIME) for the chip + handling
function fileKind(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const t = file.type || "";
  if (t.startsWith("image") || ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"].includes(ext)) return { label: "IMG", color: "#60a5fa", image: true };
  if (ext === "pdf" || t === "application/pdf") return { label: "PDF", color: "#ef4444" };
  if (["ppt", "pptx", "key"].includes(ext) || t.includes("presentation")) return { label: "PPT", color: "#f97316" };
  if (["xls", "xlsx", "xlsm", "csv", "tsv"].includes(ext) || t.includes("spreadsheet") || t.includes("excel")) return { label: "XLS", color: "#22c55e" };
  if (["doc", "docx", "pages", "rtf"].includes(ext) || t.includes("word")) return { label: "DOC", color: "#2563eb" };
  if (["txt", "md"].includes(ext)) return { label: "TXT", color: "#64748b" };
  if (["mp3", "wav", "m4a", "aac", "ogg"].includes(ext) || t.startsWith("audio")) return { label: "AUD", color: "#8b5cf6" };
  return { label: "FILE", color: "#94a3b8" };
}

// Pull readable text out of a .pptx (a ZIP of XML) with no external library:
// parse the ZIP central directory, inflate each slide with DecompressionStream, grab <a:t> runs.
async function extractPptxText(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer);
  const decoder = new TextDecoder();
  // locate End Of Central Directory record
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65536; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return "";
  const cdCount = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < cdCount; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = decoder.decode(buf.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const slides = entries
    .filter(e => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => parseInt(a.name.match(/\d+/)[0]) - parseInt(b.name.match(/\d+/)[0]));
  const unent = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  let out = "";
  for (const e of slides) {
    const lo = e.localOffset;
    if (dv.getUint32(lo, true) !== 0x04034b50) continue;
    const dataStart = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
    const comp = buf.subarray(dataStart, dataStart + e.compSize);
    let xml = "";
    try {
      if (e.method === 0) xml = decoder.decode(comp);
      else if (e.method === 8) {
        const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        xml = await new Response(stream).text();
      } else continue;
    } catch (err) { continue; }
    const runs = (xml.match(/<a:t>([\s\S]*?)<\/a:t>/g) || []).map(m => unent(m.replace(/<\/?a:t>/g, "")));
    const slideText = runs.join(" ").trim();
    if (slideText) out += slideText + "\n\n";
  }
  return out.trim();
}

// Extract text from common study files. Returns "" when there's nothing readable.
// Pull the text layer out of a PDF (e.g. a Google Doc exported as PDF) using pdf.js.
// Returns "" for scanned/image-only PDFs that have no selectable text.
let _pdfjs = null;
async function extractPdfText(file) {
  if (!_pdfjs) {
    _pdfjs = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.8.69/pdf.min.mjs");
    // Run the parser without a separate worker file so no extra setup is needed.
    _pdfjs.GlobalWorkerOptions.workerSrc = "";
  }
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await _pdfjs.getDocument({ data, disableWorker: true }).promise;
  let out = "";
  const maxPages = Math.min(pdf.numPages, 50);
  for (let p = 1; p <= maxPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Rebuild lines: pdf.js gives items with positions; join, breaking on end-of-line markers.
    let line = "";
    for (const item of content.items) {
      line += item.str;
      if (item.hasEOL) { out += line + "\n"; line = ""; }
      else line += " ";
    }
    if (line.trim()) out += line + "\n";
    out += `\n[Page ${p}]\n\n`;
  }
  return out.trim();
}

async function extractFileText(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const cap = (s) => (s || "").slice(0, 12000);
  try {
    if (["txt", "md", "csv", "tsv"].includes(ext)) return cap(await file.text());
    if (ext === "pdf") return cap(await extractPdfText(file));
    if (["xlsx", "xls", "xlsm"].includes(ext)) {
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      return cap(wb.SheetNames.map(n => `Sheet: ${n}\n${XLSX.utils.sheet_to_csv(wb.Sheets[n])}`).join("\n\n"));
    }
    if (ext === "docx") {
      const mammoth = mammothNS.default || mammothNS;
      const res = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      return cap(res.value);
    }
    if (ext === "pptx") return cap(await extractPptxText(file));
  } catch (err) { return ""; }
  return "";
}

function BinPage({ binFiles, setBinFiles, col, isDark, T, navigate, setSets, sets, setNotes, earnBadge, addNotification, addXP, setActiveSet, setStudyMode, soundOn }) {
  const [dragging, setDragging] = useState(false);
  const [working, setWorking] = useState(null);   // id of the file currently being turned into cards
  const [review, setReview] = useState(null);     // { title, cards, fromImage }
  const [viewFile, setViewFile] = useState(null);
  const [annotation, setAnnotation] = useState("");
  const fileInput = useRef();
  const cameraInput = useRef();

  const readBase64 = (file) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });

  const addFiles = (files) => {
    if (!files.length) return [];
    const newFiles = files.map(f => ({ id: "f" + Date.now() + Math.random(), name: f.name, size: f.size, type: f.type, url: URL.createObjectURL(f), file: f, annotation: "", added: new Date().toLocaleDateString() }));
    setBinFiles(prev => [...prev, ...newFiles]);
    earnBadge("b8"); if (soundOn) playSound("add"); addNotification(`${files.length} file(s) added`); addXP(5);
    return newFiles;
  };

  // Turn a file into flashcards OR a quiz, using the file's real content when we can read it.
  const makeCards = async (file, mode = "flashcards") => {
    setWorking({ id: file.id, mode });
    const isImage = fileKind(file).image;
    const isQuiz = mode === "quiz";
    // Shared output schema so generated items can be definitions, real questions, or true/false facts.
    const quizSchema = "Return ONLY a JSON array. Each item is an object {\"type\":\"q\"|\"tf\", \"term\":\"...\", \"def\":\"...\", \"note\":\"...\"}. For \"q\": term is a clear quiz question, def is the correct SHORT answer. For \"tf\": term is a factual statement (make some statements true and some deliberately false), def is exactly \"True\" or \"False\", and note briefly explains why. Include a real mix — at least a third of the items should be \"tf\". 8-14 items. No markdown, no extra text.";
    const flashSchema = "Return ONLY a JSON array. Each item is an object {\"type\":\"def\"|\"q\"|\"tf\", \"term\":\"...\", \"def\":\"...\", \"note\":\"...\"}. Most items are \"def\" (term + a 1-2 sentence definition). Also include several \"tf\" items (term is a factual statement, some true and some false; def is exactly \"True\" or \"False\"; note explains why) and a few \"q\" items (term is a question, def is the answer). 10-20 items. No markdown, no extra text.";
    try {
      let cards = [];
      if (isImage && file.file) {
        const base64 = await readBase64(file.file);
        const system = isQuiz
          ? "You turn the study material in an image into a quiz. Read EVERYTHING in the image and test the key facts, terms, definitions, dates, formulas, and concepts. " + quizSchema
          : "You turn study material in an image into a thorough study deck. Read EVERYTHING in the image and cover every term, definition, date, formula, name, rule, or fact worth memorizing — the small details too. " + flashSchema;
        const resp = await fetch(AI_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "claude-sonnet-4-6", max_tokens: 2500, system,
            messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: file.type, data: base64 } }, { type: "text", text: isQuiz ? "Write a quiz from this image." : "Make a complete flashcard deck from this image." }] }],
          }),
        });
        const data = await resp.json();
        cards = JSON.parse((data.content?.[0]?.text || "[]").replace(/```json|```/g, "").trim());
        earnBadge("b10");
      } else {
        const content = await extractFileText(file.file || file);
        if (content && content.trim().length > 40) {
          // We have the real text — build from the actual content.
          const system = isQuiz
            ? "You are a teacher writing a quiz from the student's own study material. Use ONLY the provided content. " + quizSchema
            : "You build a study deck from the student's own study material. Use ONLY the provided content; include the small details, not just the headlines. " + flashSchema;
          const aiText = await callAI(system, `Material title: "${file.name}"\n\nContent:\n${content}`, 3000);
          cards = JSON.parse(aiText.replace(/```json|```/g, "").trim());
        } else {
          // Couldn't read text (e.g. image-only slides) — fall back to the topic in the filename.
          const system = isQuiz
            ? "You write a study quiz for a topic. " + quizSchema
            : "You build a thorough study deck for a topic. " + flashSchema;
          const aiText = await callAI(system, `Create ${isQuiz ? "a quiz" : "a detailed flashcard deck"} for study material titled: "${file.name}".`, 2000);
          cards = JSON.parse(aiText.replace(/```json|```/g, "").trim());
          addNotification("Couldn't read much text in that file — generated from the title instead");
        }
      }
      cards = (Array.isArray(cards) ? cards : []).filter(c => c && c.term && c.def).map(c => {
        const type = ["def", "q", "tf"].includes(c.type) ? c.type : "def";
        let def = String(c.def);
        if (type === "tf") def = /^\s*t(rue)?\b/i.test(def) ? "True" : "False";
        return { term: String(c.term), def, type, note: c.note ? String(c.note) : "" };
      });
      if (!cards.length) throw new Error("no cards");
      setReview({ title: file.name.replace(/\.[^/.]+$/, ""), cards, fromImage: isImage, mode });
    } catch {
      addNotification("Couldn't generate automatically — add items manually");
      setReview({ title: file.name.replace(/\.[^/.]+$/, ""), cards: [{ term: "", def: "" }, { term: "", def: "" }], fromImage: isImage, mode });
    }
    setWorking(null);
  };

  // Read a file's content and write organized study notes straight into the Notes tab.
  const makeNotes = async (file) => {
    setWorking({ id: file.id, mode: "notes" });
    const isImage = fileKind(file).image;
    const title = file.name.replace(/\.[^/.]+$/, "");
    const guide = "Write clear, well-organized study notes a student can revise from. Use plain text only (no bold markers like ** and no markdown tables). Put each section heading on its own line starting with \"## \" in normal Title Case (not all capitals) — for example \"## Causes of the War\". Under each heading use concise bullet points starting with \"• \". Cover the key concepts, definitions, dates, formulas, names, and facts — the important details, not just the big ideas. Start with a one-line overview at the very top (no heading), and end with a section titled exactly \"## Key Takeaways\". Keep it focused and skimmable.";
    let content = "";
    try {
      if (isImage && file.file) {
        const base64 = await readBase64(file.file);
        const resp = await fetch(AI_ENDPOINT, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1600, system: guide,
            messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: file.type, data: base64 } }, { type: "text", text: "Read everything in this image and write study notes from it." }] }] }),
        });
        const data = await resp.json();
        content = (data.content?.[0]?.text || "").trim();
      } else {
        const text = await extractFileText(file.file || file);
        const prompt = text && text.trim().length > 40
          ? `Material title: "${file.name}"\n\nContent:\n${text}\n\nWrite study notes from this content.`
          : `Write study notes for study material titled: "${file.name}".`;
        content = (await callAI(guide, prompt, 1600)).trim();
      }
      content = cleanTutor(content); // strip any stray markdown / render real math symbols
      if (!content) throw new Error("empty");
      const note = { id: "n" + Date.now(), title, content, updated: new Date().toLocaleDateString() };
      setNotes(prev => [...prev, note]);
      addXP(20); earnBadge("b16");
      addNotification(`Notes saved to your Notes tab from "${title}"`);
      navigate("notes");
    } catch {
      addNotification("Couldn't generate notes from that file — try another one.");
    }
    setWorking(null);
  };

  // Snap a photo and jump straight into card-making.
  const snap = (file) => {
    const added = addFiles([file]);
    if (added[0]) makeCards(added[0]);
  };

  const updateCard = (i, key, val) => setReview(r => ({ ...r, cards: r.cards.map((c, j) => j === i ? { ...c, [key]: val } : c) }));

  const saveReview = () => {
    const cards = review.cards.filter(c => c.term.trim() && c.def.trim());
    if (!cards.length) { addNotification("Add at least one complete item"); return; }
    const isQuiz = review.mode === "quiz";
    const newSet = {
      id: "s" + Date.now(), title: review.title.trim() || "New Set", subject: "Other", folder: "From Bin", color: isQuiz ? "#f59e0b" : "#c084fc",
      cards: cards.map((c, i) => ({ id: "c" + Date.now() + i, term: c.term, def: c.def, type: c.type || "def", note: c.note || "", confidence: 0 })),
    };
    setSets(prev => [...prev, newSet]);
    addXP(25);
    setReview(null);
    if (isQuiz && setActiveSet && setStudyMode) {
      setActiveSet(newSet); setStudyMode("test"); navigate("study");
      addNotification(`Quiz ready — ${cards.length} questions!`);
    } else {
      addNotification(`"${newSet.title}" saved with ${cards.length} cards!`);
      navigate("library");
    }
  };

  const tile = { borderRadius: 16, padding: "26px 20px", textAlign: "center", cursor: "pointer", transition: "all 0.2s" };

  return (
    <div style={{ padding: 24, maxWidth: 820, margin: "0 auto" }}>
      <div style={{ fontWeight: 800, fontSize: 20, marginBottom: 8, color: T.text }}>Resource Bin</div>
      <p style={{ fontSize: 13, color: T.textMuted, marginBottom: 18 }}>Drop in files or snap a photo of your notes. F-Minus reads the content — including PowerPoint, Excel, Word, and images — and turns it into flashcards, a quiz, or ready-made study notes.</p>

      <div style={{ display: "flex", gap: 12, marginBottom: 18, flexWrap: "wrap" }}>
        <div onDrop={e => { e.preventDefault(); setDragging(false); addFiles(Array.from(e.dataTransfer.files)); }}
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onClick={() => fileInput.current?.click()}
          style={{ ...tile, flex: "2 1 320px", border: `2px dashed ${dragging ? col.primary : T.border}`, background: dragging ? (isDark ? col.primary + "11" : col.light) : T.surface2 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: T.text }}>Drop files here or click to upload</div>
          <div style={{ fontSize: 12, color: T.textMuted, marginTop: 3 }}>PDF, Word, PowerPoint, Excel, images, audio</div>
        </div>
        <div onClick={() => cameraInput.current?.click()}
          style={{ ...tile, flex: "1 1 200px", border: `2px solid ${T.border}`, background: T.surface, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
          <svg width="30" height="30" fill="none" stroke={col.primary} strokeWidth="1.6" strokeLinecap="round" style={{ marginBottom: 6 }}><rect x="3" y="8" width="24" height="18" rx="3"/><circle cx="15" cy="17" r="5"/><path d="M11 8l1.5-3h5L18 8"/></svg>
          <div style={{ fontSize: 14, fontWeight: 600, color: T.text }}>Snap a photo</div>
          <div style={{ fontSize: 12, color: T.textMuted, marginTop: 3 }}>Notes, textbook, whiteboard</div>
        </div>
        <input ref={fileInput} type="file" multiple style={{ display: "none" }} onChange={e => addFiles(Array.from(e.target.files))} />
        <input ref={cameraInput} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => e.target.files[0] && snap(e.target.files[0])} />
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {binFiles.map((file, i) => {
          const kind = fileKind(file);
          return (
          <div key={file.id} className="card rise" style={{ background: T.surface, borderRadius: 14, padding: 14, display: "flex", alignItems: "center", gap: 12, animationDelay: `${i * 40}ms` }}>
            <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.04em", color: "#fff", background: kind.color, borderRadius: 8, padding: "5px 7px", flexShrink: 0, minWidth: 34, textAlign: "center" }}>
              {kind.label}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: T.text }}>{file.name}</div>
              <div style={{ fontSize: 11, color: T.textMuted }}>{(file.size / 1024).toFixed(1)} KB — {file.added}</div>
            </div>
            <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
              <button onClick={() => { setViewFile(file); setAnnotation(file.annotation || ""); }} style={{ padding: "6px 12px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 600 }}>View</button>
              <button onClick={() => makeCards(file, "flashcards")} disabled={!!working} style={{ padding: "6px 12px", background: isDark ? "#16a34a22" : "#f0fdf4", color: "#16a34a", border: "none", borderRadius: 8, cursor: working ? "default" : "pointer", fontSize: 11, fontWeight: 600, opacity: working && working.id !== file.id ? 0.5 : 1 }}>
                {working && working.id === file.id && working.mode === "flashcards" ? "Working…" : "Flashcards"}
              </button>
              <button onClick={() => makeCards(file, "quiz")} disabled={!!working} style={{ padding: "6px 12px", background: isDark ? "#f59e0b22" : "#fffbeb", color: "#d97706", border: "none", borderRadius: 8, cursor: working ? "default" : "pointer", fontSize: 11, fontWeight: 600, opacity: working && working.id !== file.id ? 0.5 : 1 }}>
                {working && working.id === file.id && working.mode === "quiz" ? "Working…" : "Quiz"}
              </button>
              <button onClick={() => makeNotes(file)} disabled={!!working} style={{ padding: "6px 12px", background: isDark ? "#8b5cf622" : "#f5f3ff", color: "#7c3aed", border: "none", borderRadius: 8, cursor: working ? "default" : "pointer", fontSize: 11, fontWeight: 600, opacity: working && working.id !== file.id ? 0.5 : 1 }}>
                {working && working.id === file.id && working.mode === "notes" ? "Working…" : "Notes"}
              </button>
              <button onClick={() => { if (soundOn) playSound("trash"); setBinFiles(prev => prev.filter(f => f.id !== file.id)); }} style={{ padding: "6px 9px", background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11 }}>x</button>
            </div>
          </div>
          );
        })}
        {binFiles.length === 0 && <EmptyState T={T} col={col} title="Your bin is empty" hint="Drop a file or snap a photo above to get started." />}
      </div>

      {review && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: T.surface, borderRadius: 16, padding: 24, maxWidth: 640, width: "100%", maxHeight: "85vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <div style={{ fontWeight: 700, fontSize: 16, color: T.text }}>{review.mode === "quiz" ? "Review your quiz" : "Review your flashcards"}</div>
              <button onClick={() => setReview(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: T.textMuted }}>x</button>
            </div>
            <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 12 }}>{review.cards.length} {review.mode === "quiz" ? "questions" : "cards"} generated{review.fromImage ? " from your photo" : ""}. Edit anything before {review.mode === "quiz" ? "starting" : "saving"}.</div>
            <Input T={T} value={review.title} onChange={e => setReview(r => ({ ...r, title: e.target.value }))} placeholder="Set title" style={{ width: "100%", marginBottom: 12, fontWeight: 600 }} />
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
              {review.cards.map((c, i) => (
                <div key={i} style={{ background: T.surface2, border: `1px solid ${T.border}`, borderRadius: 10, padding: 10, display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <div style={{ width: 22, height: 22, background: isDark ? col.primary + "33" : col.light, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: col.primary, flexShrink: 0, marginTop: 2 }}>{i + 1}</div>
                  <Input T={T} value={c.term} onChange={e => updateCard(i, "term", e.target.value)} placeholder={review.mode === "quiz" ? "Question" : "Term"} style={{ flex: 1 }} />
                  <Input T={T} value={c.def} onChange={e => updateCard(i, "def", e.target.value)} placeholder={review.mode === "quiz" ? "Answer" : "Definition"} style={{ flex: 2 }} />
                  <button onClick={() => setReview(r => ({ ...r, cards: r.cards.filter((_, j) => j !== i) }))} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 16, flexShrink: 0, marginTop: 4 }}>x</button>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setReview(r => ({ ...r, cards: [...r.cards, { term: "", def: "" }] }))} style={{ flex: 1, padding: 10, background: T.surface2, border: `1px dashed ${T.border}`, borderRadius: 10, cursor: "pointer", fontSize: 13, color: T.textMuted }}>+ Add {review.mode === "quiz" ? "Question" : "Card"}</button>
              <Btn col={col} onClick={saveReview} style={{ flex: 2, padding: 10 }}>{review.mode === "quiz" ? "Start Quiz" : "Save to Library"}</Btn>
            </div>
          </div>
        </div>
      )}

      {viewFile && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: T.surface, borderRadius: 16, padding: 24, maxWidth: 560, width: "100%", maxHeight: "80vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 14 }}>
              <div style={{ fontWeight: 700, color: T.text }}>{viewFile.name}</div>
              <button onClick={() => setViewFile(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: T.textMuted }}>x</button>
            </div>
            {viewFile.type.startsWith("image") ? <img src={viewFile.url} alt={viewFile.name} style={{ width: "100%", borderRadius: 8, marginBottom: 12 }} /> : (
              <div style={{ background: T.surface2, borderRadius: 8, padding: 14, marginBottom: 12, fontSize: 13, color: T.textMuted }}>
                {viewFile.name} — <a href={viewFile.url} download={viewFile.name} style={{ color: col.primary }}>Download</a>
              </div>
            )}
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: T.text }}>Annotations</div>
            <textarea value={annotation} onChange={e => setAnnotation(e.target.value)} placeholder="Add notes about this file..." style={{ width: "100%", height: 80, padding: 10, borderRadius: 8, border: `1px solid ${T.border}`, fontSize: 13, resize: "none", background: T.inputBg, color: T.inputColor }} />
            <Btn col={col} onClick={() => { setBinFiles(prev => prev.map(f => f.id === viewFile.id ? { ...f, annotation } : f)); setViewFile(null); addNotification("Annotation saved!"); }} style={{ marginTop: 8 }}>Save</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// CALENDAR PAGE
// ============================================================
function CalendarPage({ testEvents, setTestEvents, col, isDark, T, earnBadge, addNotification }) {
  const [currentDate, setCurrentDate] = useState(new Date());
  const [showAdd, setShowAdd] = useState(false);
  const [newEvent, setNewEvent] = useState({ title: "", date: "", color: "#60a5fa", type: "test" });
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [plan, setPlan] = useState("");
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [confirmId, setConfirmId] = useState(null);   // overdue event pending removal

  const year = currentDate.getFullYear(), month = currentDate.getMonth();
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const monthName = currentDate.toLocaleString("default", { month: "long" });

  const eventsMap = {};
  testEvents.forEach(e => { eventsMap[e.date] = [...(eventsMap[e.date] || []), e]; });

  const addEvent = () => {
    if (!newEvent.title || !newEvent.date) return;
    setTestEvents(prev => [...prev, { ...newEvent, id: "e" + Date.now() }]);
    if (testEvents.length >= 2) earnBadge("b11");
    addNotification(`${newEvent.title} added to calendar!`);
    setShowAdd(false); setNewEvent({ title: "", date: "", color: "#60a5fa", type: "test" });
  };

  const generatePlan = async (event) => {
    setSelectedEvent(event); setLoadingPlan(true);
    const days = Math.ceil((new Date(event.date) - new Date()) / 86400000);
    try {
      const text = await callAI(
        "You create concise, actionable study plans for students. Return plain text only, no markdown headers or bullets — just clean paragraphs or numbered steps.",
        days <= 1
          ? `Create a crunch-mode emergency study plan for a student who has "${event.title}" tomorrow. Give 4-5 specific hourly tasks for the day, tips for retaining information fast, and what to prioritize.`
          : `Create a ${days}-day study plan for a student preparing for "${event.title}" in ${days} days. Break it into daily tasks with time estimates, and include advice on spaced repetition and what to do the night before.`
      );
      setPlan(text);
    } catch { setPlan("Could not generate plan — check your connection."); }
    setLoadingPlan(false);
  };

  const selStyle = { padding: "9px 12px", borderRadius: 9, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13 };
  const days = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

  return (
    <div style={{ padding: 24, maxWidth: 820, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
        <div style={{ fontWeight: 800, fontSize: 20, color: T.text }}>Study Calendar</div>
        <Btn col={col} onClick={() => setShowAdd(true)}>+ Add Event</Btn>
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <button onClick={() => setCurrentDate(new Date(year, month - 1, 1))} style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, padding: "6px 12px", cursor: "pointer", color: T.text, fontSize: 14 }}>‹</button>
        <div style={{ fontWeight: 700, fontSize: 15, color: T.text }}>{monthName} {year}</div>
        <button onClick={() => setCurrentDate(new Date(year, month + 1, 1))} style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, padding: "6px 12px", cursor: "pointer", color: T.text, fontSize: 14 }}>›</button>
      </div>

      <div style={{ background: T.surface, borderRadius: 16, border: `1px solid ${T.border}`, overflow: "hidden", marginBottom: 20 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)" }}>
          {days.map(d => <div key={d} style={{ textAlign: "center", padding: "9px 4px", fontSize: 11, fontWeight: 700, color: T.textMuted, background: T.surface2 }}>{d}</div>)}
          {Array.from({ length: firstDay }).map((_, i) => <div key={"e" + i} />)}
          {Array.from({ length: daysInMonth }, (_, i) => {
            const day = i + 1;
            const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
            const ev = eventsMap[dateStr] || [];
            const isToday = new Date().toISOString().split("T")[0] === dateStr;
            return (
              <div key={day} onClick={() => ev.length > 0 && generatePlan(ev[0])} style={{ padding: "7px 3px", textAlign: "center", fontSize: 12, minHeight: 50, borderTop: `1px solid ${T.border}`, cursor: ev.length > 0 ? "pointer" : "default" }}>
                <div style={{ width: 24, height: 24, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto", background: isToday ? col.primary : "transparent", color: isToday ? "#fff" : T.text, fontWeight: isToday ? 700 : 400, fontSize: 12 }}>{day}</div>
                {ev.map(e => <div key={e.id} style={{ marginTop: 2, background: e.color, borderRadius: 4, fontSize: 9, color: "#fff", padding: "1px 3px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.title}</div>)}
              </div>
            );
          })}
        </div>
      </div>

      <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10, color: T.text }}>All Events</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {testEvents.sort((a, b) => new Date(a.date) - new Date(b.date)).map(e => {
          const daysLeft = Math.ceil((new Date(e.date) - new Date()) / 86400000);
          const overdue = daysLeft < 0;
          return (
            <div key={e.id} style={{ background: T.surface, border: `1px solid ${T.border}`, borderLeft: `4px solid ${overdue ? "#94a3b8" : e.color}`, borderRadius: 10, padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, opacity: overdue ? 0.85 : 1 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13, color: T.text }}>{e.title}</div>
                <div style={{ fontSize: 11, color: T.textMuted }}>{e.date} — {e.type}</div>
              </div>
              {overdue ? (
                confirmId === e.id ? (
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                    <span style={{ fontSize: 11, color: T.textMuted }}>Remove?</span>
                    <button onClick={() => { setTestEvents(prev => prev.filter(x => x.id !== e.id)); setConfirmId(null); addNotification("Removed from your calendar"); }} style={{ padding: "5px 12px", background: "#ef4444", color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 700 }}>Remove</button>
                    <button onClick={() => setConfirmId(null)} style={{ padding: "5px 10px", background: "transparent", color: T.textMuted, border: `1px solid ${T.border}`, borderRadius: 8, cursor: "pointer", fontSize: 11 }}>Keep</button>
                  </div>
                ) : (
                  <button onClick={() => setConfirmId(e.id)} title="Click to remove from calendar" style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 12px", background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", border: "none", borderRadius: 20, cursor: "pointer", fontSize: 12, fontWeight: 700, flexShrink: 0 }}>
                    Overdue
                    <svg width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M3 3l6 6M9 3l-6 6" /></svg>
                  </button>
                )
              ) : (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: daysLeft <= 1 ? "#ef4444" : daysLeft <= 3 ? "#f97316" : T.textMuted }}>{daysLeft === 0 ? "Today" : `${daysLeft}d`}</div>
                  <button onClick={() => generatePlan(e)} style={{ padding: "5px 10px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 600 }}>Plan</button>
                  <button onClick={() => setTestEvents(prev => prev.filter(x => x.id !== e.id))} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 14 }}>x</button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {showAdd && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: T.surface, borderRadius: 16, padding: 24, maxWidth: 400, width: "100%", border: `1px solid ${T.border}` }}>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 14, color: T.text }}>Add Event</div>
            <Input T={T} value={newEvent.title} onChange={e => setNewEvent(p => ({ ...p, title: e.target.value }))} placeholder="Event title" style={{ width: "100%", marginBottom: 10 }} />
            <input type="date" value={newEvent.date} onChange={e => setNewEvent(p => ({ ...p, date: e.target.value }))} style={{ ...selStyle, width: "100%", marginBottom: 10 }} />
            <select value={newEvent.type} onChange={e => setNewEvent(p => ({ ...p, type: e.target.value }))} style={{ ...selStyle, width: "100%", marginBottom: 12 }}>
              {["test", "quiz", "assignment", "vacation", "sick day", "out"].map(t => <option key={t}>{t}</option>)}
            </select>
            <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
              {["#60a5fa", "#4ade80", "#f97316", "#c084fc", "#fb7185", "#ef4444"].map(c => (
                <button key={c} onClick={() => setNewEvent(p => ({ ...p, color: c }))} style={{ width: 28, height: 28, borderRadius: "50%", background: c, border: newEvent.color === c ? "3px solid #1e293b" : "none", cursor: "pointer" }} />
              ))}
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <Btn col={col} variant="ghost" onClick={() => setShowAdd(false)} style={{ flex: 1 }}>Cancel</Btn>
              <Btn col={col} onClick={addEvent} style={{ flex: 1 }}>Add</Btn>
            </div>
          </div>
        </div>
      )}

      {selectedEvent && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: T.surface, borderRadius: 16, padding: 24, maxWidth: 500, width: "100%", maxHeight: "80vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 12, color: T.text }}>Study Plan: {selectedEvent.title}</div>
            {loadingPlan
              ? <div style={{ textAlign: "center", padding: 32, color: T.textMuted }}>Generating your plan...</div>
              : <div style={{ whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.7, color: T.text, background: T.surface2, borderRadius: 10, padding: 16 }}>{plan}</div>
            }
            <Btn col={col} onClick={() => { setSelectedEvent(null); setPlan(""); }} style={{ marginTop: 12, width: "100%" }}>Got it</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// AI TUTOR PAGE
// ============================================================
// Convert plain-text / LaTeX math into real Unicode symbols (√, ², ×, π, ≤ …).
const SUP_MAP = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ", "a": "ᵃ", "b": "ᵇ", "c": "ᶜ", "x": "ˣ", "y": "ʸ", ".": "·" };
const toSup = (str) => String(str).split("").map(ch => SUP_MAP[ch] ?? ch).join("");
function mathify(input) {
  if (!input) return input;
  let s = String(input);
  const wrap = (a, b) => {
    const w = (x) => (/^[\w.]+$/.test(x.trim()) ? x.trim() : "(" + x.trim() + ")");
    return w(a) + "/" + w(b);
  };
  // fractions: \frac{a}{b}, frac{a}{b}, frac(a,b)
  s = s.replace(/\\?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (m, a, b) => wrap(a, b));
  s = s.replace(/\\?frac\s*\(([^()]*)\)\s*\(([^()]*)\)/g, (m, a, b) => wrap(a, b));
  s = s.replace(/\\?frac\s*\(([^(),]*),\s*([^()]*)\)/g, (m, a, b) => wrap(a, b));
  // square roots
  s = s.replace(/\\?sqrt\s*\{([^{}]*)\}/g, "√($1)");
  s = s.replace(/\\?sqrt\s*\(([^()]*)\)/g, "√($1)");
  s = s.replace(/\\?sqrt\s+([A-Za-z0-9.]+)/g, "√$1");
  // exponents
  s = s.replace(/\^\{([^{}]*)\}/g, (m, g) => toSup(g));
  s = s.replace(/\^\(([^()]*)\)/g, (m, g) => toSup("(" + g + ")"));
  s = s.replace(/\^(-?\d+)/g, (m, g) => toSup(g));
  s = s.replace(/\^([A-Za-z0-9])/g, (m, g) => toSup(g));
  // greek + named constants (whole word only)
  const greek = { pi: "π", theta: "θ", alpha: "α", beta: "β", gamma: "γ", delta: "δ", Delta: "Δ", lambda: "λ", mu: "μ", sigma: "σ", Sigma: "Σ", omega: "ω", Omega: "Ω", phi: "φ", rho: "ρ", tau: "τ" };
  s = s.replace(/\\?\b(pi|theta|alpha|beta|gamma|delta|Delta|lambda|mu|sigma|Sigma|omega|Omega|phi|rho|tau)\b/g, (m, g) => greek[g] || m);
  // operators & relations
  s = s.replace(/\\times/g, " × ").replace(/(\w|\))\s*\*\s*(?=\w|\()/g, "$1 × ");
  s = s.replace(/\\cdot/g, " · ").replace(/\\div/g, " ÷ ");
  s = s.replace(/\\(?:le|leq)\b/g, " ≤ ").replace(/\\(?:ge|geq)\b/g, " ≥ ").replace(/\\neq\b/g, " ≠ ");
  s = s.replace(/<=/g, "≤").replace(/>=/g, "≥").replace(/!=/g, "≠");
  s = s.replace(/\+\/-|\+-/g, "±").replace(/\\pm\b/g, "±");
  s = s.replace(/\\(?:infty|infinity)\b|\binfinity\b/g, "∞");
  s = s.replace(/->/g, "→").replace(/=>/g, "⇒").replace(/\\degree(?:s)?\b|\bdegrees\b/g, "°");
  // common vulgar fractions
  // Vulgar fractions (no lookbehind — Safari < 16.4 compatible)
  const FRAC = { "1/2": "½", "1/3": "⅓", "2/3": "⅔", "1/4": "¼", "3/4": "¾" };
  s = s.replace(/(^|[^\d.])([13]\/[234]|2\/3)(?![\d.])/g, (m, pre, f) => pre + (FRAC[f] || f));
  return s;
}

// Strip markdown bold/asterisks and any LaTeX delimiters; normalize bullets; render real math symbols.
function cleanTutor(t) {
  return mathify((t || "")
    .replace(/\*\*/g, "")
    .replace(/__/g, "")
    .replace(/\\\(|\\\)|\\\[|\\\]/g, "")
    .replace(/\$\$?/g, "")
    .replace(/`{1,3}/g, "")
    .replace(/^\s*[-*]\s+/gm, "• "));
}
// Is this line a header like "Step 4", "Step 4:", a markdown heading, or a short ALL-CAPS title?
function isHeaderLine(line) {
  const t = line.trim();
  if (!t) return false;
  if (/^#{1,6}\s+/.test(t)) return true;
  if (/^(step|part|phase|problem|example|solution)\s*\d*\s*[:.)]?\s*$/i.test(t)) return true;
  if (/^(step|part|phase)\s*\d+\s*[:.)]/i.test(t)) return true;
  if (t.length <= 40 && /[A-Z]/.test(t) && t === t.toUpperCase() && /^[A-Z0-9 ,'"\-:()]+$/.test(t)) return true;
  return false;
}
function TutorText({ text, color, headerColor }) {
  const lines = cleanTutor(text).split("\n");
  return (
    <>
      {lines.map((raw, i) => {
        if (raw.trim() === "") return <div key={i} style={{ height: 8 }} />;
        if (isHeaderLine(raw)) {
          const clean = raw.replace(/^#{1,6}\s+/, "").trim();
          return <div key={i} style={{ fontSize: 17, fontWeight: 800, color: headerColor, margin: "10px 0 4px", lineHeight: 1.3 }}>{clean}</div>;
        }
        return <div key={i} style={{ fontSize: 16, lineHeight: 1.6, color }}>{raw}</div>;
      })}
    </>
  );
}

// Render an AI message: normal text, but if it contains an <svg> diagram, render that inline.
function renderAiMessage(text, T, col) {
  const str = String(text || "");
  const start = str.indexOf("<svg");
  if (start === -1) return <TutorText text={str} color={T.text} headerColor={col.primary} />;
  const end = str.indexOf("</svg>");
  const svg = end !== -1 ? str.slice(start, end + 6) : str.slice(start);
  const before = str.slice(0, start).trim();
  const after = end !== -1 ? str.slice(end + 6).trim() : "";
  return (
    <>
      {before && <TutorText text={before} color={T.text} headerColor={col.primary} />}
      <div style={{ margin: "8px 0", padding: 10, background: "#fff", border: `1px solid ${T.border}`, borderRadius: 12, overflowX: "auto", textAlign: "center" }} dangerouslySetInnerHTML={{ __html: svg }} />
      {after && <TutorText text={after} color={T.text} headerColor={col.primary} />}
    </>
  );
}

function TutorPage({ messages, setMessages, sets, setSets, binFiles, testEvents, xp, level, initialPrompt, clearPrompt, notes, setNotes, attachedNoteId, clearAttachedNote, setActiveSet, setStudyMode, col, isDark, T, navigate, earnBadge, soundOn, addNotification, addXP }) {
  // The note the tutor is currently "looking at" (live — edits show up immediately)
  const anote = attachedNoteId ? (notes || []).find(n => n.id === attachedNoteId) : null;
  const announcedNote = useRef(null);
  useEffect(() => {
    if (anote && announcedNote.current !== anote.id) {
      announcedNote.current = anote.id;
      setMessages(prev => [...prev, { role: "ai", text: `I'm looking at your note "${anote.title}". Ask me to edit it, reorganize it, add to it, quiz you on it, or turn it into a diagram.` }]);
    }
  }, [attachedNoteId]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [doc, setDoc] = useState(null); // { name, text, image, mediaType } attached document/screenshot
  const [quizzing, setQuizzing] = useState(false);
  const bottomRef = useRef();
  const msgCount = useRef(messages.length);
  const sentPrompt = useRef(false);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  // A highlight from Notes arrived — send it once as an explain or diagram request.
  useEffect(() => {
    if (!initialPrompt || sentPrompt.current) return;
    sentPrompt.current = true;
    const { text, mode } = initialPrompt;
    const msg = mode === "diagram"
      ? `Create a clear, labeled diagram that visualizes this. Respond with an inline SVG diagram and a one-line caption:\n\n"${text}"`
      : `Explain this part of my notes clearly:\n\n"${text}"`;
    clearPrompt && clearPrompt();
    setTimeout(() => send(msg), 150);
  }, [initialPrompt]);

  // Update the most recent message (the one currently being streamed in)
  const updateLast = (text, isStreaming) => setMessages(prev => {
    const c = [...prev];
    if (c.length) c[c.length - 1] = { ...c[c.length - 1], text, streaming: isStreaming };
    return c;
  });

  // Reveal text gradually, the way a chat AI types as it "thinks"
  const revealReply = async (full) => {
    setStreaming(true);
    setMessages(prev => [...prev, { role: "ai", text: "", streaming: true }]);
    const tokens = full.split(/(\s+)/); // keep whitespace so spacing is preserved
    let acc = "";
    for (let k = 0; k < tokens.length; k++) {
      acc += tokens[k];
      updateLast(acc, true);
      if (tokens[k].trim()) await new Promise(r => setTimeout(r, 18 + Math.random() * 22));
    }
    updateLast(full, false);
    setStreaming(false);
  };

  const send = async (overrideText) => {
    if (loading || streaming) return;
    const raw = (overrideText || input).trim();
    if (!raw) return;
    setInput("");
    setMessages(prev => [...prev, { role: "user", text: raw }]);
    if (soundOn) playSound("send");
    setLoading(true);
    msgCount.current++;
    if (msgCount.current >= 10) earnBadge("b9");

    const weakCards = sets.flatMap(s => s.cards.filter(c => c.confidence === 0));
    const upcoming = testEvents.filter(e => Math.ceil((new Date(e.date) - new Date()) / 86400000) <= 7);
    const systemPrompt = `You are F-Minus AI Tutor — a brilliant, friendly academic tutor for students. You can:
- Solve math problems step by step (algebra, geometry, calculus, statistics)
- Identify themes, motifs, symbolism, and literary devices in texts
- Explain science, history, grammar, and any academic subject in depth
- Create study quizzes based on the student's sets
- Build personalized study plans
- Explain concepts clearly with analogies and examples

Student context:
- Level ${level}, ${xp} XP
- Weak cards: ${weakCards.map(c => c.term).join(", ") || "none"}
- Upcoming tests: ${upcoming.map(e => e.title).join(", ") || "none"}
- Study sets: ${sets.map(s => s.title).join(", ") || "none"}
- Files the student uploaded to their Resource Bin: ${binFiles.length ? binFiles.map(f => `"${f.name}"`).join(", ") : "none"}

You can see the names of the files in the student's Resource Bin. When the student mentions "my file", "my notes", "my PowerPoint", "my worksheet", or asks what they should study, refer to these files by name, help them decide which to focus on, and remind them they can turn any file into flashcards, a quiz, or notes from the Resource Bin. You cannot see the inside contents of a Bin file unless the student pastes the text or attaches it here.

${doc ? `The student has ATTACHED a document to this conversation named "${doc.name}".${doc.text ? ` Its text content (with [Page N] markers where available) is below. Use it to answer questions and cite page numbers like "(p. 3)" when you can:\n\n${doc.text.slice(0, 9000)}` : " It is an image/screenshot — read it visually to answer."}` : ""}

${anote ? `The student has OPENED their note "${anote.title}" with you. Here is its full current content:\n\n${String(anote.content || "").slice(0, 9000)}\n\nYou can EDIT this note directly. When the student asks you to edit, rewrite, reorganize, fix, expand, shorten, or add to it, reply with ONE short sentence saying what you changed, then the COMPLETE updated note wrapped exactly in <updated_note> and </updated_note> tags. Keep the note's plain-text format: lines starting with "## " for headings and "• " for bullets, no markdown bold. Always include the ENTIRE note inside the tags (unchanged parts too) — the app replaces the whole note with what's inside them. For diagram/visual requests about the note, use the inline SVG rule instead of editing.` : ""}

Diagrams: when the student asks you to draw, diagram, visualize, graph, or "make a visual/image" of something, respond with a single inline SVG (use a viewBox, no fixed width/height, keep it under ~500x360, use simple shapes, arrows, and <text> labels) that illustrates the idea, followed by a one-line caption. Do not describe the SVG in words — just output it.

Works cited: when the student asks for a works cited page, bibliography, references, or citations (MLA, APA, or Chicago) — especially right after you've helped with an essay or paper — produce a properly formatted citation list immediately. If you don't know the exact sources, ask the student to list them (title, author, year, URL/publisher), then format them correctly. Alphabetize entries and use hanging-indent style conventions.

Always be encouraging, clear, and thorough. For math, show every step. For literature, explain the reasoning. Keep responses focused and under 250 words unless a detailed solution is needed.

Formatting rules (important):
- Write in plain, human-readable text. Do NOT use LaTeX or any math markup — no \\( \\), \\[ \\], or $ signs.
- Use real math symbols directly when helpful: √ for square roots, ² ³ ⁿ for exponents, × ÷ · for operations, π θ for constants, ≤ ≥ ≠ ± → for relations, and a/b for fractions. For example write "x²", "√9", "πr²", not "x^2", "sqrt(9)", or "\\frac".
- Do NOT use markdown bold or asterisks (no ** **). Do not use markdown tables.
- When you work through steps, label them on their own line like "Step 1:", "Step 2:", and so on.`;

    try {
      let reply;
      if (doc && doc.image) {
        // Attached screenshot/image → use vision so the tutor can actually read it.
        const resp = await fetch(AI_ENDPOINT, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1000, system: systemPrompt,
            messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: doc.mediaType, data: doc.image } }, { type: "text", text: raw }] }] }),
        });
        const data = await resp.json();
        reply = data.content?.[0]?.text || "";
      } else {
        // A full rewritten note needs room, so allow longer replies while a note is open.
        reply = await callAI(systemPrompt, raw, anote ? 2500 : 1000);
      }
      // If the tutor edited the open note, save the new version and confirm instead of dumping it in chat.
      if (anote && reply && reply.includes("<updated_note>")) {
        const m = reply.match(/<updated_note>\s*([\s\S]*?)\s*<\/updated_note>/);
        if (m && m[1].trim()) {
          setNotes(prev => prev.map(n => n.id === anote.id ? { ...n, content: m[1].trim(), updated: new Date().toLocaleDateString() } : n));
          addNotification(`Note "${anote.title}" updated`);
          const summary = reply.replace(m[0], "").trim();
          reply = (summary ? summary + "\n\n" : "") + `Done — I've saved the changes to your note "${anote.title}". Open it in Notes to see the new version.`;
        }
      }
      if (soundOn) playSound("receive");
      setLoading(false);
      await revealReply(reply || "I'm not sure how to answer that — try rephrasing?");
    } catch {
      setLoading(false);
      await revealReply("Having trouble connecting right now. Check your connection and try again.");
    }
  };

  const toB64 = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });

  // Attach a document/screenshot so the tutor can read it and cite it.
  const attachFile = async (file) => {
    if (!file) return;
    const kind = fileKind(file);
    try {
      if (kind.image) {
        const image = await toB64(file);
        setDoc({ name: file.name, image, mediaType: file.type });
      } else {
        addNotification("Reading document…");
        const text = await extractFileText(file);
        if (!text) { addNotification(`Couldn't read text from "${file.name}".`); return; }
        setDoc({ name: file.name, text });
      }
      if (soundOn) playSound("add");
      addNotification(`Attached "${file.name}" — ask about it or make a cited quiz.`);
    } catch { addNotification("Couldn't attach that file."); }
  };

  // Read the attached document and build a quiz whose explanations cite page numbers.
  const makeCitedQuiz = async () => {
    if (!doc || quizzing) return;
    setQuizzing(true);
    const guide = 'Create a quiz from the provided study material. Return ONLY a JSON array of 6-12 questions: [{"term":"question or term","def":"the correct answer","type":"q"|"tf"|"def","note":"a short explanation; when [Page N] markers are present in the material, cite the page like (p. 3)"}]. Mix multiple-choice-style questions, true/false, and definitions. Base every question strictly on the material. No markdown, no extra text.';
    try {
      let out;
      if (doc.image) {
        const resp = await fetch(AI_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1500, system: guide, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: doc.mediaType, data: doc.image } }, { type: "text", text: "Make a cited quiz from this." }] }] }) });
        const data = await resp.json(); out = data.content?.[0]?.text || "";
      } else {
        out = await callAI(guide, `Material: "${doc.name}"\n\n${doc.text}`, 1500);
      }
      let cards = JSON.parse(out.replace(/```json|```/g, "").trim());
      cards = (cards || []).filter(c => c && c.term && c.def).map((c, i) => ({ id: "c" + Date.now() + i, term: String(c.term), def: String(c.def), type: c.type || "q", note: c.note || "", confidence: 0 }));
      if (!cards.length) throw new Error("empty");
      const set = { id: "s" + Date.now(), title: `Quiz: ${doc.name.replace(/\.[^/.]+$/, "")}`, subject: "Other", folder: "From Documents", color: "#a78bfa", cards };
      setSets(prev => [...prev, set]);
      addXP(15); if (soundOn) playSound("complete");
      addNotification(`Made a ${cards.length}-question cited quiz.`);
      setActiveSet(set); setStudyMode("test"); navigate("study");
    } catch { addNotification("Couldn't build a quiz from that document — try another file."); }
    setQuizzing(false);
  };

  const suggestions = anote ? [
    "Make a diagram of this note",
    "Clean up and organize this note",
    "Summarize the key points",
    "Add more detail where it's thin",
    "Quiz me on this note",
    "Fix any mistakes in this note",
  ] : [
    "Quiz me on my weak cards",
    "Create a works cited page",
    "Make it harder",
    "Explain that more simply",
    "Give me a hint",
    "Help me plan today's studying",
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 56px)", maxWidth: 720, margin: "0 auto" }}>
      {/* Header */}
      <div style={{ padding: "12px 20px", borderBottom: `1px solid ${T.border}`, background: T.header, display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
        <div style={{ width: 36, height: 36, borderRadius: "50%", background: `linear-gradient(135deg, ${col.primary}, ${col.primary}88)`, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <svg width="18" height="18" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>
        </div>
        <div>
          <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>AI Tutor</div>
          <div style={{ fontSize: 11, color: T.textMuted }}>Solve problems, explain concepts, build study plans</div>
        </div>
      </div>

      {/* Messages */}
      <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
        {messages.map((m, i) => (
          <div key={i} style={{ display: "flex", justifyContent: m.role === "user" ? "flex-end" : "flex-start", gap: 8, alignItems: "flex-end" }}>
            {m.role === "ai" && (
              <div style={{ width: 28, height: 28, borderRadius: "50%", background: isDark ? col.primary + "33" : col.light, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <svg width="14" height="14" fill="none" stroke={col.primary} strokeWidth="2" strokeLinecap="round"><circle cx="7" cy="5" r="3"/><path d="M1 13c0-2.5 2.4-4.5 6-4.5s6 2 6 4.5"/></svg>
              </div>
            )}
            <div style={{
              maxWidth: "76%", padding: "10px 14px",
              borderRadius: m.role === "user" ? "18px 18px 4px 18px" : "18px 18px 18px 4px",
              background: m.role === "user" ? col.primary : T.surface,
              color: m.role === "user" ? "#fff" : T.text,
              border: m.role === "ai" ? `1px solid ${T.border}` : "none",
              fontSize: 13, lineHeight: 1.6, whiteSpace: m.role === "user" ? "pre-wrap" : "normal",
              boxShadow: isDark ? "none" : "0 2px 8px rgba(0,0,0,0.06)",
            }}>
              {m.role === "ai"
                ? <>{renderAiMessage(m.text, T, col)}{m.streaming && <span className="caret" />}</>
                : m.text}
            </div>
            {m.role === "user" && (
              <div style={{ width: 28, height: 28, borderRadius: "50%", background: col.primary, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "#fff", fontSize: 10, fontWeight: 700 }}>You</div>
            )}
          </div>
        ))}
        {loading && (
          <div style={{ display: "flex", justifyContent: "flex-start", gap: 8, alignItems: "flex-end" }}>
            <div style={{ width: 28, height: 28, borderRadius: "50%", background: isDark ? col.primary + "33" : col.light, display: "flex", alignItems: "center", justifyContent: "center" }}>
              <svg width="14" height="14" fill="none" stroke={col.primary} strokeWidth="2" strokeLinecap="round"><circle cx="7" cy="5" r="3"/><path d="M1 13c0-2.5 2.4-4.5 6-4.5s6 2 6 4.5"/></svg>
            </div>
            <div style={{ padding: "12px 16px", background: T.surface, border: `1px solid ${T.border}`, borderRadius: "18px 18px 18px 4px", display: "flex", alignItems: "center", gap: 5 }}>
              {[0, 1, 2].map(d => (
                <span key={d} style={{ width: 7, height: 7, borderRadius: "50%", background: col.primary, display: "inline-block", animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />
              ))}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Note the tutor is looking at */}
      {anote && (
        <div style={{ padding: "8px 16px 0", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, background: isDark ? col.primary + "22" : col.light, color: col.primary, borderRadius: 20, padding: "5px 12px", fontSize: 12, fontWeight: 600 }}>
            <svg width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 2h8v10H2z" /><path d="M4 5h4M4 7.5h4" /></svg>
            Reading your note: {anote.title}
            <button onClick={clearAttachedNote} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 13, padding: 0, marginLeft: 2 }}>×</button>
          </span>
        </div>
      )}

      {/* Attached document chip + make-cited-quiz */}
      {doc && (
        <div style={{ padding: "8px 16px 0", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, background: isDark ? col.primary + "22" : col.light, color: col.primary, borderRadius: 20, padding: "5px 12px", fontSize: 12, fontWeight: 600 }}>
            <svg width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7 2v6M4 5h6" /></svg>
            {doc.name}
            <button onClick={() => setDoc(null)} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 13, padding: 0, marginLeft: 2 }}>×</button>
          </span>
          <button onClick={makeCitedQuiz} disabled={quizzing} style={{ padding: "5px 12px", background: quizzing ? T.border : col.primary, color: "#fff", border: "none", borderRadius: 20, cursor: quizzing ? "default" : "pointer", fontSize: 12, fontWeight: 700 }}>{quizzing ? "Building quiz…" : "Make a cited quiz"}</button>
        </div>
      )}

      {/* Suggestions */}
      <div style={{ padding: "8px 16px", display: "flex", gap: 6, overflowX: "auto", borderTop: `1px solid ${T.border}`, flexShrink: 0 }}>
        {suggestions.map((s, i) => (
          <button key={i} onClick={() => send(s)} style={{ padding: "5px 10px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 20, cursor: "pointer", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" }}>{s}</button>
        ))}
      </div>

      {/* Input */}
      <div style={{ padding: "10px 16px", borderTop: `1px solid ${T.border}`, background: T.header, display: "flex", gap: 8, flexShrink: 0, alignItems: "flex-end" }}>
        <input id="tutor-file" type="file" accept="image/*,.pdf,.docx,.pptx,.xlsx,.txt,.csv,.md" style={{ display: "none" }} onChange={e => { attachFile(e.target.files[0]); e.target.value = ""; }} />
        <label htmlFor="tutor-file" title="Attach a document or screenshot" style={{ width: 44, height: 44, borderRadius: "50%", background: isDark ? col.primary + "22" : col.light, color: col.primary, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0 }}>
          <svg width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 7l-5.5 5.5a2.1 2.1 0 0 1-3-3L10 4a3 3 0 0 1 4 4l-5.5 5.5" /></svg>
        </label>
        <textarea value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => e.key === "Enter" && !e.shiftKey && (e.preventDefault(), send())} placeholder="Ask anything, or attach a PDF/screenshot..." style={{ flex: 1, padding: "10px 14px", borderRadius: 12, border: `1px solid ${T.border}`, fontSize: 13, resize: "none", height: 44, background: T.inputBg, color: T.inputColor, lineHeight: 1.4 }} />
        <button onClick={() => send()} disabled={!input.trim() || loading || streaming} style={{ width: 44, height: 44, borderRadius: "50%", background: input.trim() && !loading && !streaming ? col.primary : T.border, color: "#fff", border: "none", cursor: input.trim() && !loading && !streaming ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center", transition: "background 0.2s", flexShrink: 0 }}>
          <svg width="16" height="16" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round"><polyline points="4,12 8,4 12,12"/><polyline points="6,9 10,9"/></svg>
        </button>
      </div>
    </div>
  );
}

// ============================================================
// EXPLORE PAGE
// ============================================================
function ExplorePage({ sets, setSets, col, isDark, T, navigate, earnBadge, addNotification, addXP }) {
  const [expandedFolder, setExpandedFolder] = useState(null);
  const [expandedSub, setExpandedSub] = useState(null);
  const folderColors = { Math: "#60a5fa", Science: "#4ade80", "Reading & Writing": "#f97316", "Social Studies": "#c084fc", "Health & Fitness": "#fb7185" };

  const importSet = (folder, subfolder, cards) => {
    const newSet = { id: "s" + Date.now(), title: subfolder, subject: folder, folder: subfolder, color: "#a78bfa", cards: cards.map((c, i) => ({ ...c, id: "c" + Date.now() + i, confidence: 0 })) };
    setSets(prev => [...prev, newSet]); addXP(10); addNotification(`"${subfolder}" imported to Library!`); earnBadge("b1");
  };

  return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto" }}>
      <div style={{ fontWeight: 800, fontSize: 20, marginBottom: 4, color: T.text }}>Explore</div>
      <p style={{ fontSize: 13, color: T.textMuted, marginBottom: 20 }}>Free pre-made flashcard sets for every subject.</p>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {Object.entries(PREMADE_LIBRARY).map(([folder, subfolders], fi) => (
          <div key={folder} className="card rise" style={{ background: T.surface, borderRadius: 16, overflow: "hidden", position: "relative", animationDelay: `${fi * 45}ms` }}>
            <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 5, background: folderColors[folder] || col.primary }} />
            <button onClick={() => setExpandedFolder(expandedFolder === folder ? null : folder)} style={{ width: "100%", padding: "14px 16px 14px 20px", display: "flex", alignItems: "center", gap: 10, background: "none", border: "none", cursor: "pointer", textAlign: "left" }}>
              <span style={{ fontWeight: 700, fontSize: 14, flex: 1, color: T.text }}>{folder}</span>
              <span style={{ color: T.textMuted, fontSize: 12 }}>{Object.keys(subfolders).length} sets</span>
              <span style={{ color: folderColors[folder] || col.primary, fontSize: 12 }}>{expandedFolder === folder ? "▲" : "▼"}</span>
            </button>
            {expandedFolder === folder && (
              <div style={{ padding: "0 16px 14px" }}>
                {Object.entries(subfolders).map(([sub, cards]) => (
                  <div key={sub} style={{ border: `1px solid ${T.border}`, borderRadius: 10, marginBottom: 8, overflow: "hidden" }}>
                    <button onClick={() => setExpandedSub(expandedSub === sub ? null : sub)} style={{ width: "100%", padding: "9px 12px", display: "flex", justifyContent: "space-between", alignItems: "center", background: T.surface2, border: "none", cursor: "pointer" }}>
                      <span style={{ fontWeight: 600, fontSize: 13, color: T.text }}>{sub}</span>
                      <span style={{ fontSize: 11, color: T.textMuted }}>{cards.length} cards</span>
                    </button>
                    {expandedSub === sub && (
                      <div style={{ padding: 10, background: T.surface }}>
                        {cards.map((c, i) => (
                          <div key={i} style={{ padding: "6px 0", borderBottom: `1px solid ${T.border}`, fontSize: 12, color: T.text }}>
                            <strong>{c.term}</strong> — {c.def}
                          </div>
                        ))}
                        <Btn col={col} onClick={() => importSet(folder, sub, cards)} style={{ marginTop: 10, width: "100%", padding: 9 }}>Import to Library</Btn>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================
// NOTES PAGE
// ============================================================
// Render note text with real headings (bigger + bold; key-takeaways heading underlined) and bullets.
function NoteText({ text, color, headingColor }) {
  const lines = String(text || "").split("\n");
  const titleCase = (s) => s.toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase());
  const isKey = (s) => /\bkey\s+(takeaway|understanding|point|idea|concept)s?\b/i.test(s);
  const heading = (t, key, k) => (
    <div key={k} style={{ fontSize: 18, fontWeight: 800, color: headingColor, margin: "16px 0 6px", lineHeight: 1.3, textDecoration: key ? "underline" : "none", textUnderlineOffset: 4 }}>{mathify(t)}</div>
  );
  return (
    <>
      {lines.map((raw, i) => {
        const line = raw.replace(/\s+$/, "");
        if (line.trim() === "") return <div key={i} style={{ height: 8 }} />;
        if (/^#{1,6}\s+/.test(line)) { const t = line.replace(/^#{1,6}\s+/, "").trim(); return heading(t, isKey(t), i); }
        // legacy ALL-CAPS heading -> show as Title Case, bigger + bold
        if (line.length <= 60 && /[A-Z]/.test(line) && line === line.toUpperCase() && /^[A-Z0-9 ,'&()/:.-]+$/.test(line) && !/^•/.test(line)) {
          return heading(titleCase(line.trim()), isKey(line), i);
        }
        if (/^[•\-*]\s+/.test(line)) {
          const t = line.replace(/^[•\-*]\s+/, "");
          return <div key={i} style={{ display: "flex", gap: 8, fontSize: 14, lineHeight: 1.7, color, margin: "2px 0" }}><span style={{ color: headingColor, flexShrink: 0 }}>•</span><span>{mathify(t)}</span></div>;
        }
        return <div key={i} style={{ fontSize: 14, lineHeight: 1.7, color, margin: "3px 0" }}>{mathify(line)}</div>;
      })}
    </>
  );
}

function NotesPage({ notes, setNotes, setSets, setActiveSet, setStudyMode, sendToTutor, openNoteInTutor, col, isDark, T, navigate, addXP, addNotification, soundOn }) {
  const [sel, setSel] = useState(null); // { text, x, y } current highlight in read view
  const onSelect = () => {
    const s = window.getSelection && window.getSelection();
    const text = s ? String(s).toString().trim() : "";
    if (!text || text.length < 2) { setSel(null); return; }
    try {
      const r = s.getRangeAt(0).getBoundingClientRect();
      setSel({ text, x: r.left + r.width / 2, y: r.top });
    } catch { setSel(null); }
  };
  const [activeNote, setActiveNote] = useState(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(""); const [content, setContent] = useState("");
  const [working, setWorking] = useState(null);   // note id currently being converted
  const [ready, setReady] = useState(null);        // { noteId, set } once cards exist
  const [transcribing, setTranscribing] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const toB64 = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });

  // Drop files (photos of paper notes, PDFs, docs) and transcribe every word into a note — nothing removed.
  const transcribeFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length || transcribing) return;
    setTranscribing(true);
    const guide = "You are a faithful transcriber, not a summarizer. Transcribe ALL of the text exactly as it appears and keep every detail — every word, number, heading, bullet, list, label, and formula. Do NOT summarize, shorten, rephrase, reorder, correct, or leave anything out. Preserve the original structure. You may start a clear section heading line with \"## \" and list items with \"• \", but otherwise keep the wording verbatim. Output only the transcription as plain text.";
    let made = 0;
    for (const file of files) {
      try {
        const kind = fileKind(file);
        const title = (file.name || "Transcribed note").replace(/\.[^/.]+$/, "");
        let content = "";
        if (kind.image) {
          const b64 = await toB64(file);
          const resp = await fetch(AI_ENDPOINT, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 2200, system: guide,
              messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: file.type, data: b64 } }, { type: "text", text: "Transcribe every word of text in this image exactly, keeping all information and structure. Do not summarize." }] }] }),
          });
          const data = await resp.json();
          content = (data.content?.[0]?.text || "").trim();
        } else {
          // Text-based files: the extracted text IS the transcription — keep it verbatim.
          content = (await extractFileText(file.file || file) || "").trim();
        }
        if (!content) { addNotification(`Couldn't read text from "${file.name}"`); continue; }
        const note = { id: "n" + Date.now() + made, title, content, updated: new Date().toLocaleDateString() };
        setNotes(prev => [...prev, note]);
        made++;
      } catch { addNotification(`Couldn't transcribe "${file.name}"`); }
    }
    if (made) { addXP(10 * made); if (soundOn) playSound("chime"); addNotification(`${made} note${made > 1 ? "s" : ""} added from your files`); }
    setTranscribing(false);
  };

  const openNote = (n) => { setActiveNote(n); setTitle(n.title); setContent(n.content); setEditing(false); };
  const newNote = () => { setActiveNote({}); setTitle(""); setContent(""); setEditing(true); };
  const save = () => {
    if (!title.trim()) { addNotification("Give your note a title first."); return; }
    const stamp = new Date().toLocaleDateString();
    if (activeNote?.id) {
      const updated = { ...activeNote, title, content, updated: stamp };
      setNotes(prev => prev.map(n => n.id === activeNote.id ? updated : n));
      setActiveNote(updated);
    } else {
      const created = { id: "n" + Date.now(), title, content, updated: stamp };
      setNotes(prev => [...prev, created]);
      setActiveNote(created);
    }
    setEditing(false); if (soundOn) playSound("save"); addNotification("Note saved!");
  };

  // Turn a note into an appropriately-sized flashcard set (count scales with the notes).
  const makeCards = async (note) => {
    setWorking(note.id); setReady(null);
    try {
      const aiText = await callAI(
        "You turn a student's notes into a flashcard deck. Make as many cards as the notes actually warrant — one for each distinct term, fact, definition, date, formula, or concept in the notes. Short notes may yield only a few cards; dense notes may yield 15-20 or more. Do not pad to a number and do not force a fixed count. Each definition is 1-2 clear sentences based on the notes. Return ONLY a JSON array: [{\"term\":\"...\",\"def\":\"...\"}]. No markdown, no extra text.",
        `Title: "${note.title}"\n\nNotes:\n${note.content || "(no body text)"}\n\nTurn these notes into an appropriately sized flashcard deck.`,
        2000
      );
      const cards = JSON.parse(aiText.replace(/```json|```/g, "").trim());
      if (!cards.length) throw new Error("no cards");
      const set = {
        id: "s" + Date.now(), title: note.title, subject: "Other", folder: "From Notes", color: "#a78bfa",
        cards: cards.map((c, i) => ({ id: "c" + Date.now() + i, term: c.term, def: c.def, confidence: 0 })),
      };
      setSets(prev => [...prev, set]);
      addXP(20);
      setReady({ noteId: note.id, set });
      addNotification(`Made ${set.cards.length} cards from "${note.title}" — pick a study mode below.`);
    } catch {
      addNotification("Couldn't turn that note into cards — try adding more detail.");
    }
    setWorking(null);
  };

  const study = (set, mode) => { setActiveSet(set); setStudyMode(mode); navigate("study"); };
  const modes = [
    { id: "flashcards", label: "Flashcards" },
    { id: "test",       label: "Test" },
    { id: "match",      label: "Match" },
    { id: "learn",      label: "Learn" },
  ];

  if (activeNote !== null) return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
        <button onClick={() => setActiveNote(null)} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontWeight: 600, fontSize: 13 }}>Back</button>
        {editing
          ? <Btn col={col} onClick={save}>Save</Btn>
          : <div style={{ display: "flex", gap: 8 }}>
              {activeNote.id && <Btn col={col} onClick={() => openNoteInTutor(activeNote.id)}>AI Tutor</Btn>}
              <Btn col={col} variant="secondary" onClick={() => setEditing(true)}>Edit</Btn>
            </div>}
      </div>
      {editing ? (<>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Note title..." style={{ width: "100%", padding: "12px 0", fontSize: 22, fontWeight: 800, border: "none", outline: "none", background: "transparent", marginBottom: 8, color: T.text }} />
        <div style={{ height: 1, background: T.border, marginBottom: 12 }} />
        <textarea value={content} onChange={e => setContent(e.target.value)} placeholder="Start writing... (use ## before a line to make it a heading)" style={{ width: "100%", minHeight: "55vh", padding: 0, fontSize: 14, lineHeight: 1.8, border: "none", outline: "none", background: "transparent", resize: "none", color: T.text }} />
      </>) : (<>
        <div style={{ fontSize: 26, fontWeight: 800, color: T.text, marginBottom: 4 }}>{title || "Untitled"}</div>
        {activeNote.updated && <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 14 }}>{activeNote.updated}</div>}
        <div style={{ height: 1, background: T.border, marginBottom: 16 }} />
        <div onMouseUp={onSelect} onTouchEnd={onSelect}>
          {content.trim()
            ? <NoteText text={content} color={T.text} headingColor={col.primary} />
            : <div style={{ fontSize: 14, color: T.textMuted }}>This note is empty. Tap Edit to add something.</div>}
        </div>
        <div style={{ fontSize: 11, color: T.textMuted, marginTop: 18, fontStyle: "italic" }}>Tip: highlight any part of this note to ask the AI Tutor about it or turn it into a diagram.</div>
        {sel && (
          <div style={{ position: "fixed", left: Math.min(Math.max(sel.x, 90), (typeof window !== "undefined" ? window.innerWidth : 400) - 90), top: Math.max(sel.y - 48, 8), transform: "translateX(-50%)", zIndex: 55, display: "flex", gap: 6, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, padding: 6, boxShadow: "var(--sh-md)" }}>
            <button onClick={() => { sendToTutor(sel.text, "explain"); setSel(null); }} style={{ padding: "6px 12px", background: col.primary, color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>Ask AI Tutor</button>
            <button onClick={() => { sendToTutor(sel.text, "diagram"); setSel(null); }} style={{ padding: "6px 12px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>Make a diagram</button>
          </div>
        )}
      </>)}
    </div>
  );

  return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
        <div style={{ fontWeight: 800, fontSize: 20, color: T.text }}>Notes</div>
        <Btn col={col} onClick={newNote}>+ New Note</Btn>
      </div>

      {/* Drop paper notes / files to transcribe verbatim into a note */}
      <div
        onDragOver={e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => { e.preventDefault(); setDragOver(false); transcribeFiles(e.dataTransfer.files); }}
        style={{ border: `2px dashed ${dragOver ? col.primary : T.border}`, borderRadius: 16, padding: "20px 18px", textAlign: "center", marginBottom: 20, background: dragOver ? (isDark ? col.primary + "14" : col.light) : T.surface, transition: "all 0.15s" }}
      >
        <input id="notes-file-input" type="file" multiple accept="image/*,.pdf,.docx,.pptx,.xlsx,.xls,.txt,.csv,.md" style={{ display: "none" }} onChange={e => { transcribeFiles(e.target.files); e.target.value = ""; }} />
        <input id="notes-cam-input" type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => { transcribeFiles(e.target.files); e.target.value = ""; }} />
        <div style={{ width: 42, height: 42, borderRadius: 12, background: col.primary + "1f", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 10px" }}>
          <svg width="22" height="22" fill="none" stroke={col.primary} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" /><path d="M11 3v10" /><path d="M7 7l4-4 4 4" /></svg>
        </div>
        <div style={{ fontWeight: 700, color: T.text }}>{transcribing ? "Transcribing your notes…" : "Drop paper notes or files here"}</div>
        <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4, lineHeight: 1.5 }}>Photo of handwritten notes, PDF, Word, or text — we transcribe every word into a note, nothing left out.</div>
        {!transcribing && (
          <div style={{ marginTop: 12, display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
            <label htmlFor="notes-file-input" style={{ padding: "8px 16px", background: col.primary, color: "#fff", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Choose files</label>
            <label htmlFor="notes-cam-input" style={{ padding: "8px 16px", background: isDark ? col.primary + "22" : col.light, color: col.primary, borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Take a photo</label>
          </div>
        )}
        {transcribing && (
          <div style={{ marginTop: 12, display: "flex", gap: 5, justifyContent: "center" }}>
            {[0, 1, 2].map(d => <span key={d} style={{ width: 7, height: 7, borderRadius: "50%", background: col.primary, animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />)}
          </div>
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {notes.map((n, i) => (
          <div key={n.id} className="card rise" style={{ background: T.surface, borderRadius: 16, padding: 16, animationDelay: `${i * 45}ms` }}>
            <div onClick={() => openNote(n)} style={{ cursor: "pointer" }}>
              <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>{n.title}</div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>{n.updated} — {n.content.substring(0, 90)}...</div>
            </div>
            <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${T.border}`, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {ready && ready.noteId === n.id ? (
                <>
                  <span style={{ fontSize: 12, color: T.textMuted, marginRight: 2 }}>Study as:</span>
                  {modes.map(m => (
                    <button key={m.id} onClick={() => study(ready.set, m.id)} style={{ padding: "6px 14px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{m.label}</button>
                  ))}
                </>
              ) : (
                <button onClick={() => makeCards(n)} disabled={!!working} style={{ padding: "8px 16px", background: isDark ? "#16a34a22" : "#f0fdf4", color: "#16a34a", border: "none", borderRadius: 10, cursor: working ? "default" : "pointer", fontSize: 12, fontWeight: 600, opacity: working && working !== n.id ? 0.5 : 1 }}>
                  {working === n.id ? "Making cards…" : "Make Flashcards"}
                </button>
              )}
            </div>
          </div>
        ))}
        {notes.length === 0 && <EmptyState T={T} col={col} title="No notes yet" hint="Write one, or drop a photo of your paper notes above to transcribe them here." />}
      </div>
    </div>
  );
}

// ============================================================
// PROGRESS PAGE
// ============================================================
function ProgressPage({ sets, xp, level, xpInLevel, streak, earnedBadges, col, isDark, T }) {
  const stats = [
    { label: "Level", value: level },
    { label: "Total XP", value: xp },
    { label: "Streak", value: `${streak}d` },
    { label: "Sets", value: sets.length },
    { label: "Badges", value: earnedBadges.length },
  ];

  return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto" }}>
      <div style={{ fontWeight: 800, fontSize: 20, marginBottom: 20, color: T.text }}>Progress</div>

      <div className="card card-md" style={{ background: T.surface, borderRadius: 16, padding: 20, marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
          <div style={{ fontWeight: 700, color: T.text }}>Level {level}</div>
          <div style={{ fontSize: 13, color: T.textMuted }}>{xpInLevel}/100 XP</div>
        </div>
        <div style={{ background: isDark ? "#ffffff14" : "#eef2f7", borderRadius: 8, height: 10 }}>
          <div style={{ width: `${xpInLevel}%`, background: `linear-gradient(90deg, ${THEMES.sage.gold}, #E8C97A)`, height: 10, borderRadius: 8, transition: "width 0.5s" }} />
        </div>
        <div style={{ fontSize: 12, color: T.textMuted, marginTop: 6 }}>{100 - xpInLevel} XP to Level {level + 1}</div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", gap: 12 }}>
        {stats.map((s, i) => (
          <div key={i} className="card rise" style={{ background: T.surface, borderRadius: 14, padding: 16, textAlign: "center", animationDelay: `${i * 40}ms` }}>
            <div style={{ fontWeight: 800, fontSize: 22, color: col.primary }}>{s.value}</div>
            <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================
// BADGES PAGE
// ============================================================
function BadgesPage({ earnedBadges, col, isDark, T }) {
  const [open, setOpen] = useState({});
  const rarityColor = { common: "#94a3b8", rare: "#3b82f6", epic: "#a855f7", legendary: "#f59e0b", mythical: "#db2777" };
  const tiers = [
    { id: "common", label: "Common" },
    { id: "rare", label: "Rare" },
    { id: "epic", label: "Epic" },
    { id: "legendary", label: "Legendary" },
    { id: "mythical", label: "Mythical" },
  ];

  const renderBadge = (b, i) => {
    const earned = earnedBadges.includes(b.id);
    const rc = rarityColor[b.rarity];
    const hidden = b.rarity === "mythical" && !earned; // mythical: don't reveal how to get it
    return (
      <div key={b.id} className={`card${earned ? " lift" : ""} rise`} style={{
        background: earned ? T.surface : T.surface2,
        borderRadius: 16, padding: 18, textAlign: "center", opacity: earned ? 1 : 0.6,
        boxShadow: earned ? `0 8px 22px ${rc}33` : "var(--sh-sm)",
        animationDelay: `${i * 30}ms`,
      }}>
        <div style={{
          width: 50, height: 50, borderRadius: "50%", margin: "0 auto 10px",
          display: "flex", alignItems: "center", justifyContent: "center",
          background: earned ? `linear-gradient(135deg, ${rc}33, ${rc}14)` : (hidden ? rc + "14" : T.surface2),
          boxShadow: earned && (b.rarity === "legendary" || b.rarity === "epic" || b.rarity === "mythical") ? `0 0 0 4px ${rc}22` : "none",
          color: earned ? rc : (hidden ? rc : T.textMuted),
        }}>
          <BadgeIcon id={hidden ? "mystery" : b.id} color="currentColor" size={24} />
        </div>
        <div style={{ fontWeight: 700, fontSize: 12, color: T.text }}>{hidden ? "???" : b.name}</div>
        <div style={{ fontSize: 10, color: T.textMuted, marginTop: 2, lineHeight: 1.3 }}>{hidden ? "Hidden — unlock to reveal" : b.desc}</div>
        <div style={{ marginTop: 6, fontSize: 10, fontWeight: 700, color: rc, textTransform: "uppercase", letterSpacing: "0.04em" }}>{b.rarity}</div>
        <div style={{ fontSize: 10, color: col.primary }}>{hidden ? "+??? XP" : `+${b.xp} XP`}</div>
        {earned && <div style={{ marginTop: 3, fontSize: 10, color: "#16a34a", fontWeight: 700 }}>Earned</div>}
      </div>
    );
  };

  return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto" }}>
      <div style={{ fontWeight: 800, fontSize: 20, marginBottom: 4, color: T.text }}>Badges</div>
      <div style={{ fontSize: 13, color: T.textMuted, marginBottom: 20 }}>{earnedBadges.length}/{BADGES.length} unlocked</div>

      {tiers.map(tier => {
        const list = BADGES.filter(b => b.rarity === tier.id);
        if (!list.length) return null;
        const rc = rarityColor[tier.id];
        const unlocked = list.filter(b => earnedBadges.includes(b.id));
        const locked = list.filter(b => !earnedBadges.includes(b.id));
        const isOpen = !!open[tier.id];
        const shown = isOpen ? [...unlocked, ...locked] : unlocked; // preview = your unlocked ones first
        return (
          <div key={tier.id} style={{ marginBottom: 24 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
              <span style={{ width: 12, height: 12, borderRadius: 4, background: rc, boxShadow: `0 0 0 3px ${rc}22` }} />
              <span style={{ fontWeight: 800, fontSize: 15, color: T.text }}>{tier.label}</span>
              <span style={{ fontSize: 12, color: T.textMuted }}>{unlocked.length}/{list.length}</span>
              {locked.length > 0 && (
                <button onClick={() => setOpen(o => ({ ...o, [tier.id]: !o[tier.id] }))} style={{ marginLeft: "auto", padding: "5px 12px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 11, fontWeight: 700, background: isOpen ? rc : (isDark ? rc + "22" : rc + "14"), color: isOpen ? "#fff" : rc }}>
                  {isOpen ? "Show fewer" : `Show all (${locked.length} locked)`}
                </button>
              )}
            </div>
            {shown.length === 0 ? (
              <div style={{ background: T.surface2, borderRadius: 14, padding: "18px", fontSize: 12, color: T.textMuted, textAlign: "center" }}>
                None unlocked yet{locked.length > 0 ? " — tap “Show all” to see what’s here." : "."}
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 12 }}>
                {shown.map((b, i) => renderBadge(b, i))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ============================================================
// SETTINGS PAGE
// ============================================================
function SettingsPage({ theme, setTheme, bgKey, setBgKey, soundOn, setSoundOn, language, setLanguage, avatar, setAvatar, userName, setUserName, account, onSignOut, col, isDark, T, level, xp, xpInLevel, addNotification, tr }) {
  const languages = ["English", "Español", "Français", "Deutsch", "Português", "Italiano", "中文", "日本語", "한국어", "العربية", "हिन्दी", "Русский"];
  const panel = { background: T.surface, borderRadius: 16, padding: 20, marginBottom: 14 };
  const avObj = AVATARS.find(a => a.id === avatar) || AVATARS[0];
  return (
    <div style={{ padding: 24, maxWidth: 620, margin: "0 auto" }}>
      <div style={{ fontWeight: 800, fontSize: 20, marginBottom: 20, color: T.text }}>{tr("Settings")}</div>

      {account && (
        <div className="card rise" style={panel}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Account</div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, color: T.text, fontSize: 14 }}>{account.name}</div>
              <div style={{ fontSize: 12, color: T.textMuted, overflow: "hidden", textOverflow: "ellipsis" }}>{account.email}</div>
            </div>
            <button onClick={onSignOut} style={{ padding: "8px 16px", background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 700 }}>Sign out</button>
          </div>
          <div style={{ fontSize: 11, color: T.textMuted, marginTop: 10, lineHeight: 1.5 }}>Your sets, XP, badges, notes, and settings are saved to this account on this device. Signing out keeps your progress for next time.</div>
        </div>
      )}

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Profile</div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ width: 60, height: 60, borderRadius: "50%", background: "#fff", border: `3px solid ${avObj.color}`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, boxShadow: "var(--sh-md)", overflow: "hidden", transition: "border-color 0.25s ease" }}>
            <AvatarGlyph id={avObj.id} size={46} color="#15212e" />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <input
              value={userName}
              onChange={e => setUserName(e.target.value.slice(0, 24))}
              placeholder="Your name"
              style={{
                fontWeight: 700, color: T.text, background: "transparent",
                border: "none", borderBottom: `1.5px solid ${T.border}`, outline: "none",
                fontSize: 15, padding: "2px 0", width: "100%", maxWidth: 220, fontFamily: "inherit",
              }}
            />
            <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>Level {level} — {xp} XP total</div>
            <div style={{ marginTop: 5, background: isDark ? "#ffffff14" : "#eef2f7", borderRadius: 4, height: 4, width: 120 }}>
              <div style={{ width: `${xpInLevel}%`, background: col.primary, height: 4, borderRadius: 4 }} />
            </div>
          </div>
        </div>
        <div style={{ marginTop: 16, fontSize: 12, fontWeight: 600, color: T.textMuted, marginBottom: 8 }}>Choose your character</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {AVATARS.map(a => (
            <button key={a.id} onClick={() => setAvatar(a.id)} title={a.id} style={{
              width: 50, height: 50, borderRadius: "50%", background: "#fff", cursor: "pointer", padding: 0, overflow: "hidden",
              display: "flex", alignItems: "center", justifyContent: "center",
              border: `${avatar === a.id ? 3 : 2}px solid ${a.color}`,
              boxShadow: avatar === a.id ? `0 0 0 3px ${a.color}55, var(--sh-md)` : "var(--sh-sm)",
              transform: avatar === a.id ? "translateY(-2px)" : "none", transition: "all 0.18s ease",
            }}>
              <AvatarGlyph id={a.id} size={38} color="#15212e" />
            </button>
          ))}
        </div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Language</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {languages.map(lang => (
            <button key={lang} onClick={() => { setLanguage(lang); addNotification(`Language set to ${lang}`); }} style={{
              padding: "8px 14px", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600,
              border: "none",
              background: language === lang ? col.primary : (isDark ? col.primary + "1f" : T.surface2),
              color: language === lang ? "#fff" : T.text,
              boxShadow: language === lang ? "var(--sh-sm)" : "none",
            }}>{lang}</button>
          ))}
        </div>
        <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Btn col={col} onClick={() => window.location.reload()} style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <svg width="15" height="15" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M13.5 7a5.5 5.5 0 1 0 .4 4"/><path d="M13.5 2.5V7H9"/></svg>
            Reload app
          </Btn>
          <span style={{ fontSize: 11, color: T.textMuted }}>Current: <strong style={{ color: T.text }}>{language}</strong></span>
        </div>
        <div style={{ marginTop: 8, fontSize: 11, color: T.textMuted, lineHeight: 1.5 }}>
          Navigation and titles switch instantly. Your choice is saved, so reload anytime to refresh the whole app.
        </div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Color Theme</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {Object.entries(THEMES).map(([name, t]) => (
            <button key={name} onClick={() => setTheme(name)} title={name} style={{ width: 36, height: 36, borderRadius: "50%", background: t.primary, cursor: "pointer", border: theme === name ? "3px solid #fff" : "2px solid transparent", boxShadow: theme === name ? `0 0 0 3px ${t.primary}, var(--sh-md)` : "var(--sh-sm)", transition: "all 0.15s" }} />
          ))}
        </div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Background Color</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {Object.entries(BG_OPTIONS).map(([key, opt]) => (
            <button key={key} onClick={() => setBgKey(key)} title={opt.label} style={{ width: 36, height: 36, borderRadius: 10, background: opt.hex, cursor: "pointer", border: bgKey === key ? `3px solid ${col.primary}` : `1px solid ${opt.dark ? "#ffffff33" : "#e2e8f0"}`, boxShadow: "var(--sh-sm)", transition: "border 0.15s", position: "relative" }}>
              {opt.dark && <div style={{ position: "absolute", bottom: 2, right: 2, width: 8, height: 8, borderRadius: "50%", background: "#fff", opacity: 0.4 }} />}
            </button>
          ))}
        </div>
        <div style={{ marginTop: 8, fontSize: 11, color: T.textMuted }}>Hover over a color to see its name. Dark backgrounds are marked with a dot.</div>
      </div>

      <div className="card rise" style={{ ...panel, marginBottom: 0 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Interactive Sounds</div>
            <div style={{ fontSize: 12, color: T.textMuted }}>Sound effects for actions and achievements</div>
          </div>
          <button onClick={() => { const next = !soundOn; setSoundOn(next); if (next) playSound("toggle"); }} style={{ width: 48, height: 26, borderRadius: 13, background: soundOn ? col.primary : (isDark ? "#ffffff22" : "#cbd5e1"), border: "none", cursor: "pointer", position: "relative", transition: "background 0.2s" }}>
            <div style={{ width: 20, height: 20, borderRadius: "50%", background: "#fff", position: "absolute", top: 3, left: soundOn ? 25 : 3, transition: "left 0.2s", boxShadow: "0 1px 4px rgba(0,0,0,0.2)" }} />
          </button>
        </div>
      </div>
    </div>
  );
}
