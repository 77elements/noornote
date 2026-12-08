/**
 * AccountSetupWizard
 * Fullscreen step-by-step wizard for new accounts to set up their profile.
 * Replaces the entire app layout (no sidebar, no 3-column grid).
 * Renders directly into #app with its own fullscreen layout.
 *
 * Steps:
 * 1. Welcome - intro text
 * 2. Username (required) - random suggestions + custom input
 * 3. Avatar (required) - upload or choose from default avatars
 * 4. Bio (optional) - textarea
 * 5. Relays (required) - pre-selected suggestions + custom add
 * 6. Done - summary + publish + go to timeline
 */

import { GLOBAL_KEY_HAS_KEY } from '../../helpers/globalStorageKeys';
import { Router } from '../../services/Router';
import { ModuleLoader } from '../../core/ModuleLoader';
import type {
  ProfileModuleApi,
  ProfileMetadata,
} from '../../modules/profile/contracts';
import { AuthService } from '../../services/AuthService';
import { TypedEventBus } from '../../core/TypedEventBus';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { ImageUploader } from '../profile/ImageUploader';
import { ToastService } from '../../services/ToastService';
import { RELAY_POOL } from '../../services/relayRedundancy/relayPool';
import { probeRelayReachability } from '../../services/RelayHealthMonitor';
import { shuffle } from '../../helpers/shuffle';
import { UserProfileService } from '../../services/UserProfileService';
import type { SettingsModuleApi } from '../../modules/settings/contracts';
import type { RelayInfo, RelayType } from '../../services/RelayConfig';
import { PlatformService } from '../../services/PlatformService';
import {
  generateSecretKey,
  getPublicKey,
  bytesToHex,
  encodeNsec,
  encodeNpub,
} from '../../services/NostrToolsAdapter';
import {
  renderUsernameField,
  renderBioField,
} from '../../helpers/profile-field-helpers';
import { setupCarouselNavigation } from '../../helpers/CarouselHelper';
import { getImageViewer } from '../ui/ImageViewer';
import { _, tn } from '../../i18n';

const platform = PlatformService.getInstance();

interface GeneratedKeypair {
  nsec: string;
  npub: string;
  privateKeyHex: string;
  publicKeyHex: string;
}

interface WizardRelay {
  url: string;
  read: boolean;
  write: boolean;
}

interface WizardInboxRelay {
  url: string;
  selected: boolean;
}

interface WizardStep {
  id: string;
  title: string;
  required: boolean;
  render: () => HTMLElement;
  validate: () => boolean;
  collect: () => void;
  /**
   * Optional skip-with-confirmation for a step that is technically required
   * but may be skipped after the user confirms an informational dialog.
   * Returns true to proceed (skip), false to stay. When present, the ">"
   * button stays enabled even while validate() is false.
   */
  confirmSkip?: () => Promise<boolean>;
}

import {
  type FollowPack,
  parseFollowPackEvent,
  filterFollowPacks,
} from '../../helpers/parseFollowPack';
import { escapeHtml, escapeCssUrl } from '../../helpers/escapeHtml';

// Word lists for random username generation
const ADJECTIVES = [
  // Positive & cheerful
  'Happy',
  'Bright',
  'Lucky',
  'Warm',
  'Jolly',
  'Sunny',
  'Lively',
  'Cozy',
  'Merry',
  'Glad',
  'Joyful',
  'Cheery',
  'Blissful',
  'Gleeful',
  'Peppy',
  'Upbeat',
  'Chipper',
  'Breezy',
  'Perky',
  'Bubbly',
  // Strength & courage
  'Bold',
  'Brave',
  'Fierce',
  'Daring',
  'Plucky',
  'Mighty',
  'Tough',
  'Sturdy',
  'Hardy',
  'Gritty',
  'Fearless',
  'Valiant',
  'Gallant',
  'Rugged',
  'Steely',
  'Staunch',
  'Stout',
  'Ironclad',
  'Resolute',
  'Undaunted',
  // Speed & agility
  'Swift',
  'Nimble',
  'Snappy',
  'Quick',
  'Agile',
  'Zippy',
  'Fleet',
  'Deft',
  'Brisk',
  'Sprightly',
  'Hasty',
  'Rapid',
  'Darting',
  'Spry',
  'Limber',
  'Lithe',
  'Bouncy',
  'Frisky',
  'Loping',
  'Scampering',
  // Calm & gentle
  'Calm',
  'Gentle',
  'Quiet',
  'Serene',
  'Mellow',
  'Steady',
  'Humble',
  'Tender',
  'Placid',
  'Tranquil',
  'Docile',
  'Meek',
  'Soothing',
  'Balmy',
  'Hushed',
  'Languid',
  'Dulcet',
  'Velvet',
  'Feathery',
  'Pillowy',
  // Intelligence & wisdom
  'Wise',
  'Clever',
  'Keen',
  'Witty',
  'Lucid',
  'Astute',
  'Sharp',
  'Crafty',
  'Shrewd',
  'Savvy',
  'Canny',
  'Brainy',
  'Learned',
  'Sage',
  'Studious',
  'Curious',
  'Pensive',
  'Knowing',
  'Mindful',
  'Thoughtful',
  // Noble & moral
  'Noble',
  'Kind',
  'Pure',
  'Grand',
  'Honest',
  'Just',
  'Fair',
  'Loyal',
  'True',
  'Gracious',
  'Virtuous',
  'Devout',
  'Earnest',
  'Sincere',
  'Worthy',
  'Regal',
  'Stately',
  'Dignified',
  'Gallant',
  'Courtly',
  // Nature & elemental
  'Wild',
  'Free',
  'Stormy',
  'Frosty',
  'Dusty',
  'Rustic',
  'Mossy',
  'Sandy',
  'Rocky',
  'Leafy',
  'Thorny',
  'Woody',
  'Muddy',
  'Dewy',
  'Ashen',
  'Smoky',
  'Misty',
  'Foggy',
  'Windy',
  'Rainy',
  // Cosmic & mystical
  'Cosmic',
  'Mystic',
  'Stellar',
  'Lunar',
  'Solar',
  'Astral',
  'Arcane',
  'Ethereal',
  'Phantom',
  'Spectral',
  'Eldritch',
  'Fabled',
  'Mythic',
  'Enchanted',
  'Charmed',
  'Haunted',
  'Veiled',
  'Cloaked',
  'Shadowy',
  'Twilight',
  // Color & light
  'Golden',
  'Silver',
  'Crimson',
  'Scarlet',
  'Azure',
  'Amber',
  'Ivory',
  'Copper',
  'Bronze',
  'Onyx',
  'Jade',
  'Ruby',
  'Coral',
  'Indigo',
  'Violet',
  'Tawny',
  'Russet',
  'Gilded',
  'Opal',
  'Pearly',
  // Texture & feel
  'Sleek',
  'Crisp',
  'Fuzzy',
  'Stark',
  'Vivid',
  'Radiant',
  'Glossy',
  'Polished',
  'Grainy',
  'Woven',
  'Braided',
  'Carved',
  'Frosted',
  'Glazed',
  'Burnished',
  'Patched',
  'Rough',
  'Smooth',
  'Silky',
  'Velvety',
  // Temperature & sensation
  'Cool',
  'Zesty',
  'Spicy',
  'Tangy',
  'Bitter',
  'Salty',
  'Peppery',
  'Toasty',
  'Molten',
  'Blazing',
  'Searing',
  'Chilly',
  'Frigid',
  'Tepid',
  'Scalding',
  'Lukewarm',
  'Glacial',
  'Volcanic',
  'Tropical',
  'Arctic',
  // Sound & rhythm
  'Loud',
  'Humming',
  'Ringing',
  'Roaring',
  'Rumbling',
  'Whispering',
  'Chanting',
  'Singing',
  'Droning',
  'Buzzing',
  'Clicking',
  'Ticking',
  'Rattling',
  'Clanking',
  'Booming',
  'Echoing',
  'Lilting',
  'Melodic',
  'Harmonic',
  'Rhythmic',
  // Size & shape
  'Tiny',
  'Vast',
  'Narrow',
  'Wide',
  'Tall',
  'Round',
  'Angular',
  'Twisted',
  'Curved',
  'Spiral',
  'Jagged',
  'Pointed',
  'Blunt',
  'Hollow',
  'Solid',
  'Dense',
  'Lean',
  'Lanky',
  'Squat',
  'Bulky',
  // Time & age
  'Ancient',
  'Primal',
  'Timeless',
  'Ageless',
  'Vintage',
  'Antique',
  'Modern',
  'Fresh',
  'Nascent',
  'Budding',
  'Dawning',
  'Dusk',
  'Eternal',
  'Fleeting',
  'Lasting',
  'Enduring',
  'Bygone',
  'Primeval',
  'Archaic',
  'Newborn',
  // Attitude & mood
  'Sly',
  'Coy',
  'Wry',
  'Smug',
  'Sassy',
  'Feisty',
  'Cheeky',
  'Grumpy',
  'Cranky',
  'Moody',
  'Gloomy',
  'Wistful',
  'Dreamy',
  'Restless',
  'Eager',
  'Anxious',
  'Defiant',
  'Stubborn',
  'Rowdy',
  'Reckless',
  // Misc evocative
  'Stark',
  'Lone',
  'Stray',
  'Rogue',
  'Nomad',
  'Vagrant',
  'Roaming',
  'Drifting',
  'Wandering',
  'Wayward',
  'Exiled',
  'Hidden',
  'Secret',
  'Obscure',
  'Remote',
  'Distant',
  'Forgotten',
  'Lost',
  'Sunken',
  'Buried',
];

const NOUNS = [
  // Animals — mammals
  'Falcon',
  'Otter',
  'Panda',
  'Eagle',
  'Wolf',
  'Dolphin',
  'Fox',
  'Owl',
  'Bear',
  'Hawk',
  'Lynx',
  'Raven',
  'Heron',
  'Whale',
  'Deer',
  'Jaguar',
  'Cobra',
  'Parrot',
  'Bison',
  'Crane',
  'Toucan',
  'Mantis',
  'Badger',
  'Gecko',
  'Pelican',
  'Moose',
  'Osprey',
  'Coyote',
  'Puffin',
  'Condor',
  'Ibis',
  'Newt',
  'Wombat',
  'Ferret',
  'Marten',
  'Salmon',
  'Finch',
  'Beetle',
  'Marlin',
  'Yak',
  'Panther',
  'Stallion',
  'Gazelle',
  'Viper',
  'Scorpion',
  'Sparrow',
  'Starling',
  'Wren',
  'Robin',
  'Magpie',
  'Albatross',
  'Stork',
  'Flamingo',
  'Chameleon',
  'Iguana',
  'Armadillo',
  'Hedgehog',
  'Squirrel',
  'Chipmunk',
  'Raccoon',
  'Possum',
  'Mole',
  'Shrew',
  'Lemur',
  'Gibbon',
  'Macaw',
  'Corgi',
  'Husky',
  'Collie',
  'Mustang',
  'Donkey',
  'Rooster',
  'Goose',
  'Swan',
  'Pigeon',
  'Moth',
  'Cricket',
  'Firefly',
  'Hornet',
  'Wasp',
  'Lobster',
  'Crab',
  'Shrimp',
  'Octopus',
  'Squid',
  'Stingray',
  'Seahorse',
  'Walrus',
  'Seal',
  'Penguin',
  'Turtle',
  'Tortoise',
  'Toad',
  'Frog',
  'Lizard',
  'Snail',
  'Clam',
  'Oyster',
  'Eel',
  'Pike',
  'Trout',
  'Perch',
  'Bass',
  'Carp',
  // Animals — mythical & exotic
  'Phoenix',
  'Griffin',
  'Dragon',
  'Sphinx',
  'Hydra',
  'Kraken',
  'Minotaur',
  'Chimera',
  'Basilisk',
  'Wyvern',
  'Gargoyle',
  'Golem',
  'Titan',
  'Centaur',
  'Cyclops',
  'Leviathan',
  'Behemoth',
  'Unicorn',
  'Pegasus',
  'Siren',
  // Objects & tools
  'Sailboat',
  'Lantern',
  'Compass',
  'Rocket',
  'Anchor',
  'Beacon',
  'Zeppelin',
  'Prism',
  'Pendulum',
  'Telescope',
  'Windmill',
  'Canoe',
  'Gondola',
  'Fiddle',
  'Hammock',
  'Kite',
  'Hourglass',
  'Trumpet',
  'Cauldron',
  'Anvil',
  'Satchel',
  'Quill',
  'Goblet',
  'Loom',
  'Abacus',
  'Barrel',
  'Mortar',
  'Chisel',
  'Bugle',
  'Shuttle',
  'Helm',
  'Flute',
  'Spindle',
  'Wagon',
  'Bellows',
  'Oar',
  'Vessel',
  'Drum',
  'Wrench',
  'Spool',
  'Dagger',
  'Shield',
  'Banner',
  'Pendant',
  'Amulet',
  'Gauntlet',
  'Chalice',
  'Scepter',
  'Trident',
  'Harpoon',
  'Locket',
  'Brooch',
  'Buckle',
  'Lever',
  'Pulley',
  'Cog',
  'Gear',
  'Valve',
  'Piston',
  'Turbine',
  'Propeller',
  'Rudder',
  'Saddle',
  'Bridle',
  'Stirrup',
  'Ladder',
  'Pulpit',
  'Lectern',
  'Easel',
  'Canvas',
  'Palette',
  'Brush',
  'Chisel',
  'Hammer',
  'Tongs',
  'Bellows',
  'Crucible',
  'Furnace',
  'Forge',
  'Kiln',
  'Lathe',
  'Plough',
  'Sickle',
  'Scythe',
  'Spade',
  'Trowel',
  'Pickaxe',
  'Lantern',
  'Torch',
  'Candle',
  'Lamp',
  'Chandelier',
  'Monocle',
  'Spyglass',
  'Sextant',
  'Astrolabe',
  'Sundial',
  'Metronome',
  'Tuning',
  'Gavel',
  'Scroll',
  'Tome',
  'Codex',
  'Atlas',
  'Ledger',
  'Inkwell',
  'Typewriter',
  'Telegraph',
  'Phonograph',
  'Camera',
  'Projector',
  // Vehicles & craft
  'Galleon',
  'Frigate',
  'Clipper',
  'Dinghy',
  'Kayak',
  'Raft',
  'Barge',
  'Trawler',
  'Schooner',
  'Corvette',
  'Biplane',
  'Glider',
  'Balloon',
  'Capsule',
  'Chariot',
  'Carriage',
  'Sleigh',
  'Sled',
  'Trolley',
  'Boxcar',
  // Nature — land
  'Horizon',
  'Comet',
  'Breeze',
  'Summit',
  'River',
  'Canyon',
  'Glacier',
  'Aurora',
  'Meadow',
  'Nebula',
  'Lagoon',
  'Tundra',
  'Reef',
  'Geyser',
  'Dune',
  'Fjord',
  'Marsh',
  'Crater',
  'Torrent',
  'Thicket',
  'Grove',
  'Ravine',
  'Estuary',
  'Ridge',
  'Basin',
  'Delta',
  'Savanna',
  'Plateau',
  'Cove',
  'Steppe',
  'Cascade',
  'Inlet',
  'Bluff',
  'Prairie',
  'Grotto',
  'Coral',
  'Pebble',
  'Driftwood',
  'Willow',
  'Cedar',
  'Birch',
  'Maple',
  'Cypress',
  'Juniper',
  'Hemlock',
  'Spruce',
  'Aspen',
  'Sequoia',
  'Banyan',
  'Bamboo',
  'Fern',
  'Thistle',
  'Clover',
  'Ivy',
  'Moss',
  'Lichen',
  'Orchid',
  'Dahlia',
  'Lotus',
  'Tulip',
  'Iris',
  'Poppy',
  'Violet',
  'Jasmine',
  'Sage',
  'Thyme',
  'Basil',
  'Rosemary',
  'Lavender',
  'Mint',
  'Bramble',
  'Briar',
  'Thorn',
  'Acorn',
  'Pinecone',
  'Boulder',
  'Cobble',
  'Granite',
  'Obsidian',
  'Slate',
  'Marble',
  'Sandstone',
  'Limestone',
  'Flint',
  'Chalk',
  'Clay',
  'Loam',
  'Humus',
  'Silt',
  'Gravel',
  // Nature — water & sky
  'Tide',
  'Wave',
  'Surf',
  'Foam',
  'Spray',
  'Mist',
  'Drizzle',
  'Downpour',
  'Squall',
  'Tempest',
  'Cyclone',
  'Typhoon',
  'Monsoon',
  'Blizzard',
  'Hailstone',
  'Sleet',
  'Thunder',
  'Lightning',
  'Rainbow',
  'Halo',
  'Eclipse',
  'Solstice',
  'Equinox',
  'Twilight',
  'Dawn',
  'Dusk',
  'Sunrise',
  'Sunset',
  'Starlight',
  'Moonbeam',
  'Sunray',
  'Cloud',
  'Cirrus',
  'Cumulus',
  'Stratus',
  'Nimbus',
  'Vortex',
  'Whirlpool',
  'Maelstrom',
  'Current',
  'Eddy',
  'Ripple',
  'Spring',
  'Brook',
  'Creek',
  'Stream',
  'Pond',
  'Lake',
  'Swamp',
  'Bog',
  'Fen',
  'Oasis',
  // Nature — earth & geology
  'Volcano',
  'Caldera',
  'Cavern',
  'Gorge',
  'Chasm',
  'Abyss',
  'Trench',
  'Fault',
  'Ledge',
  'Cliff',
  'Spire',
  'Pinnacle',
  'Mesa',
  'Butte',
  'Outcrop',
  'Moraine',
  'Glacier',
  'Iceberg',
  'Permafrost',
  'Magma',
  // Space & cosmos
  'Nova',
  'Quasar',
  'Pulsar',
  'Meteor',
  'Asteroid',
  'Orbit',
  'Galaxy',
  'Cosmos',
  'Void',
  'Rift',
  'Warp',
  'Flux',
  'Photon',
  'Proton',
  'Neutron',
  'Electron',
  'Atom',
  'Plasma',
  'Spectrum',
  'Prism',
  // Abstract — fate & drama
  'Fate',
  'Drama',
  'Chaos',
  'Order',
  'Chance',
  'Destiny',
  'Fortune',
  'Karma',
  'Nemesis',
  'Paradox',
  'Dilemma',
  'Crisis',
  'Climax',
  'Twist',
  'Plot',
  'Scheme',
  'Gambit',
  'Ruse',
  'Bluff',
  'Wager',
  'Stake',
  'Verdict',
  'Oath',
  'Pledge',
  'Vow',
  'Decree',
  'Edict',
  'Mandate',
  'Truce',
  'Pact',
  // Abstract — emotions & states
  'Fury',
  'Rage',
  'Wrath',
  'Spite',
  'Envy',
  'Pride',
  'Shame',
  'Guilt',
  'Grief',
  'Sorrow',
  'Bliss',
  'Joy',
  'Hope',
  'Dread',
  'Angst',
  'Malice',
  'Grace',
  'Mercy',
  'Valor',
  'Honor',
  'Glory',
  'Virtue',
  'Folly',
  'Hubris',
  'Guile',
  'Cunning',
  'Grit',
  'Nerve',
  'Pluck',
  'Zeal',
  // Abstract — thought & concept
  'Spark',
  'Echo',
  'Drift',
  'Ember',
  'Frost',
  'Riddle',
  'Whisper',
  'Mirage',
  'Zenith',
  'Cadence',
  'Mosaic',
  'Voyage',
  'Flare',
  'Tempo',
  'Cipher',
  'Saga',
  'Fable',
  'Rune',
  'Odyssey',
  'Verve',
  'Lumen',
  'Aura',
  'Motif',
  'Reverie',
  'Presto',
  'Quartz',
  'Axiom',
  'Tangent',
  'Theorem',
  'Maxim',
  'Creed',
  'Dogma',
  'Canon',
  'Thesis',
  'Premise',
  'Notion',
  'Whim',
  'Hunch',
  'Inkling',
  'Epiphany',
  'Omen',
  'Portent',
  'Herald',
  'Signal',
  'Beacon',
  'Token',
  'Symbol',
  'Emblem',
  'Sigil',
  'Glyph',
  'Cipher',
  'Code',
  'Key',
  'Lock',
  'Puzzle',
  'Maze',
  'Labyrinth',
  'Spiral',
  'Loop',
  'Knot',
  // Abstract — action & event
  'Clash',
  'Surge',
  'Burst',
  'Rush',
  'Dash',
  'Leap',
  'Plunge',
  'Dive',
  'Charge',
  'Rally',
  'Siege',
  'Raid',
  'Ambush',
  'Heist',
  'Quest',
  'Crusade',
  'Venture',
  'Gamble',
  'Hustle',
  'Grind',
  'Sprint',
  'March',
  'Stride',
  'Trek',
  'Pilgrimage',
  'Exodus',
  'Revolt',
  'Mutiny',
  'Coup',
  'Uprising',
  // Abstract — time & change
  'Epoch',
  'Era',
  'Moment',
  'Phase',
  'Cycle',
  'Shift',
  'Turn',
  'Pivot',
  'Onset',
  'Prelude',
  'Finale',
  'Encore',
  'Interlude',
  'Overture',
  'Crescendo',
  'Requiem',
  'Elegy',
  'Ballad',
  'Anthem',
  'Hymn',
  'Psalm',
  'Sonnet',
  'Verse',
  'Stanza',
  'Canto',
  'Prologue',
  'Epilogue',
  'Chapter',
  'Volume',
  'Scroll',
  // Abstract — society & roles
  'Outlaw',
  'Rebel',
  'Pilgrim',
  'Nomad',
  'Hermit',
  'Wanderer',
  'Drifter',
  'Sage',
  'Oracle',
  'Prophet',
  'Mystic',
  'Shaman',
  'Druid',
  'Monk',
  'Knight',
  'Squire',
  'Baron',
  'Duke',
  'Earl',
  'Marquis',
  'Consul',
  'Tribune',
  'Envoy',
  'Herald',
  'Scribe',
  'Bard',
  'Minstrel',
  'Jester',
  'Rogue',
  'Bandit',
  // Materials & substances
  'Amber',
  'Topaz',
  'Garnet',
  'Sapphire',
  'Emerald',
  'Diamond',
  'Onyx',
  'Jade',
  'Pearl',
  'Opal',
  'Cobalt',
  'Chrome',
  'Nickel',
  'Zinc',
  'Copper',
  'Bronze',
  'Brass',
  'Iron',
  'Steel',
  'Titanium',
  'Carbon',
  'Silicon',
  'Mercury',
  'Neon',
  'Argon',
  'Helium',
  'Radium',
  'Sulfur',
  'Phosphor',
  'Crystal',
  // Food & drink
  'Pepper',
  'Ginger',
  'Saffron',
  'Cinnamon',
  'Nutmeg',
  'Vanilla',
  'Cocoa',
  'Espresso',
  'Matcha',
  'Chai',
  'Mango',
  'Papaya',
  'Coconut',
  'Walnut',
  'Almond',
  'Hazel',
  'Cashew',
  'Pecan',
  'Olive',
  'Fig',
  // Music & art
  'Riff',
  'Chord',
  'Note',
  'Scale',
  'Beat',
  'Bass',
  'Treble',
  'Alto',
  'Tenor',
  'Soprano',
  'Aria',
  'Fugue',
  'Opus',
  'Sketch',
  'Fresco',
  'Mural',
  'Etching',
  'Collage',
  'Montage',
  'Tableau',
  // Architecture & places
  'Tower',
  'Citadel',
  'Bastion',
  'Rampart',
  'Turret',
  'Parapet',
  'Vault',
  'Crypt',
  'Dungeon',
  'Keep',
  'Moat',
  'Drawbridge',
  'Gatehouse',
  'Arcade',
  'Colonnade',
  'Rotunda',
  'Atrium',
  'Alcove',
  'Balcony',
  'Terrace',
  'Pavilion',
  'Gazebo',
  'Pergola',
  'Arbor',
  'Courtyard',
  'Plaza',
  'Bazaar',
  'Harbor',
  'Wharf',
  'Pier',
];

// DiceBear avatar styles to mix for variety
const DICEBEAR_STYLES = [
  'adventurer',
  'avataaars',
  'bottts',
  'fun-emoji',
  'lorelei',
  'micah',
  'notionists',
  'open-peeps',
  'personas',
  'pixel-art',
  'shapes',
  'thumbs',
];

function generateAvatarUrl(seed: string, style: string): string {
  return `https://api.dicebear.com/9.x/${style}/svg?seed=${encodeURIComponent(seed)}`;
}

function generateRandomAvatars(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const seed = `noornote-${Date.now()}-${i}-${Math.random().toString(36).slice(2)}`;
    const style = DICEBEAR_STYLES[i % DICEBEAR_STYLES.length]!;
    return generateAvatarUrl(seed, style);
  });
}

// Curated default content-relay set. Three large, long-running general-
// purpose relays plus one stable secondary. Every new account starts
// with these as Read+Write. Picked for: high user count, multi-year
// uptime, broadly compatible with every Nostr client out there.
//
// Notable omissions:
//   - `purplepag.es` — runs in the background as the canonical profile
//     indexer (see RelayConfig.getMetadataRelays). Putting it into the
//     user-facing pool would muddle its role: it's not a general
//     content-write target, it's a metadata indexer. NoorNote pushes
//     kind:0 / kind:10002 / kind:10050 to it automatically via
//     publishEverywhere regardless of the user's NIP-65 setup. Keeping
//     it out of the wizard avoids confusing the user about its role.
//   - `relay.mostr.pub` / `momostr.pink` — ActivityPub bridges. Useful
//     for users who specifically want Mastodon cross-posting, but
//     shipping them by default ships an opinion most users haven't
//     formed yet. They can be added manually in Settings → Relays.
//   - `relay.damus.io` — removed as default 2026-06-10 (relay-operator
//     conduct). Users may still add it manually in Settings.
//
// Source: stats.andotherstuff.org 2026 + cross-checked against nostr.watch
// reliability metrics. nos.lol, relay.primal.net and nostr.oxtr.dev are large,
// high-uptime general relays (verified to serve reads + accept writes for new
// accounts).
// Onboarding relay defaults come from THE central relay pool
// (src/services/relayRedundancy/relayPool.ts — one pool for wizard +
// redundancy guard, user decision 2026-12-07). No hard-coded relay URLs
// here anymore. Seeding strategy:
// 1. Synchronous fallback = first 2 pool entries (content, read+write)
//    + the approved nip40 inbox pair — live-probed at review time, so a
//    fresh account always has a sane set even if the live check below
//    never completes (user faster than the probe / offline).
// 2. A short live check (probeRelayReachability) upgrades the selection to
//    a RANDOM pair among the REACHABLE relays (user decision 2026-12-07 —
//    fresh accounts start on different relays, no herding onto the same
//    two; the guard modal also shuffles). Relays stay in the pool despite
//    temporary downtime; the check runs fresh on every wizard start.

/** Static fallback: first 2 pool entries as content relays. */
const FALLBACK_CONTENT_RELAYS: string[] = RELAY_POOL.slice(0, 2).map(
  entry => entry.url
);

/** Static fallback inbox: the APPROVED default pair (2026-12-08 — both
 *  nip17Verified: offchain.pub dropped, it WoT-filters gift-wrap writes
 *  from unknown keys). Both are RELAY_POOL members — the pool stays the
 *  source of truth for what MAY be seeded; this pins exactly what WAS
 *  approved. */
const FALLBACK_INBOX_RELAYS: string[] = [
  'wss://relay.primal.net',
  'wss://relay.ditto.pub',
];

function generateRandomUsername(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  return `${adj}${noun}`;
}

/**
 * `/setup/:step` URL param → 0-based wizard step index (docs/todos/
 * wizard-step-urls.md). Pure + exported for tests.
 *
 * - `undefined` (bare `/setup`) or malformed → null (caller decides)
 * - `step1` → 0, `step2` → 1 …
 * - Out-of-range steps clamp to the LAST step (defensive: progress saved
 *   on a platform with more steps, opened on one with fewer)
 */
export function parseWizardStepParam(
  urlStep: string | undefined,
  totalSteps: number
): number | null {
  const match = /^step(\d+)$/.exec(urlStep ?? '');
  if (!match) return null;
  const index = parseInt(match[1]!, 10) - 1;
  if (index < 0) return null;
  return Math.min(index, totalSteps - 1);
}

/**
 * `/setup/:step(/:pack)` route param → step index + optional pack naddr
 * (docs/todos/wizard-step-urls.md). Pure + exported for tests.
 *
 * - `undefined` (bare `/setup`) or invalid step → null (caller shows step 1)
 * - `step5` → { stepIndex: 4, packNaddr: null }
 * - `step5/<naddr>` → pack deep link; the naddr is returned verbatim
 *   (matched against the loaded pack list by pubkey + d-tag)
 */
export function parseWizardUrlParam(
  param: string | undefined,
  totalSteps: number
): { stepIndex: number; packNaddr: string | null } | null {
  if (param === undefined) return null;
  const slash = param.indexOf('/');
  const stepIndex = parseWizardStepParam(
    slash === -1 ? param : param.slice(0, slash),
    totalSteps
  );
  if (stepIndex === null) return null;
  const packNaddr = slash === -1 ? null : param.slice(slash + 1) || null;
  return { stepIndex, packNaddr };
}

export class AccountSetupWizard {
  private router: Router;
  private _profileApi?: ProfileModuleApi | null;
  private get profileApi(): ProfileModuleApi | null {
    return (this._profileApi ??=
      ModuleLoader.getInstance().getApi<ProfileModuleApi>('profile'));
  }
  private authService: AuthService;
  private eventBus: TypedEventBus;
  private storage: PerAccountLocalStorage;

  private steps: WizardStep[] = [];
  private currentStepIndex: number = 0;
  private profileData: Partial<ProfileMetadata> = {};
  private avatarUploader: ImageUploader | null = null;
  private publishing: boolean = false;
  private avatarChoices: string[] = [];
  private selectedRelays: WizardRelay[] = [];
  private inboxRelays: WizardInboxRelay[] = [];
  private followPacks: FollowPack[] = [];
  /** Precomputed naddr per followPacks index (pack detail URL).
   *  encodeNaddr({ kind: 39089, pubkey, identifier: d-tag }). */
  private packNaddrs: string[] = [];
  /** Deep-linked pack naddr from the URL — opened once the pack list has
   *  loaded (docs/todos/wizard-step-urls.md). */
  private pendingPackNaddr: string | null = null;
  private followPacksLoaded: boolean = false;
  private followPackView: 'grid' | 'detail' = 'grid';
  /** Follow-state cache, rebuilt from the per-account follows list — the
   * single source of truth. The member rows write through the shared
   * renderer (renderFollowPackMembers), the wizard only reads/derives.
   * null = not loaded yet. */
  private followedSet: Set<string> | null = null;
  private selectedPackIndex: number = -1;

  /** Generated keypair (before login) */
  private currentKeypair: GeneratedKeypair | null = null;
  /** Whether backup was confirmed */
  private backupConfirmed: boolean = false;

  /** The fullscreen container we inject into #app */
  private container: HTMLElement | null = null;
  /** The original #app content (MainLayout), hidden during wizard */
  private originalAppContent: HTMLElement[] = [];
  /** The one wizard instance currently mounted (back/forward remounts
   *  profile-setup — show() tears the old instance down first). */
  private static activeInstance: AccountSetupWizard | null = null;
  /** window 'router:view-changed' listener — destroys the wizard when the
   *  routed view leaves setup-view (docs/todos/wizard-step-urls.md). */
  private routeLeaveListener: ((event: Event) => void) | null = null;

  constructor() {
    this.router = Router.getInstance();
    this.authService = AuthService.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    this.storage = PerAccountLocalStorage.getInstance();

    // Build steps list based on platform
    const isDesktop = platform.isDesktop;
    const isMobile = platform.isAndroid;

    if (isDesktop) {
      // Desktop: Keypair → Backup → NoorSigner → Profile Setup → Lightning → Done
      this.steps = [
        this.createKeypairStep(),
        this.createBackupStep(),
        this.createNoorSignerImportStep(),
        this.createUsernameStep(),
        this.createAvatarStep(),
        this.createBioStep(),
        this.createFollowPacksStep(),
        this.createLightningStep(),
        this.createDoneStep(),
      ];
    } else if (isMobile) {
      // Mobile: Keypair → Backup → Profile Setup → Lightning → Done (no NoorSigner, no Extension)
      this.steps = [
        this.createKeypairStep(),
        this.createBackupStep(),
        this.createUsernameStep(),
        this.createAvatarStep(),
        this.createBioStep(),
        this.createFollowPacksStep(),
        this.createLightningStep(),
        this.createDoneStep(),
      ];
    } else {
      // Web: Keypair → Backup → Sidecar → Login → Profile Setup → Lightning → Done
      // Same order as Desktop (signer step right after the backup), with the
      // Lightning wallet at the end where it's optional.
      this.steps = [
        this.createKeypairStep(),
        this.createBackupStep(),
        this.createSidecarStep(),
        this.createLoginStep(),
        this.createUsernameStep(),
        this.createAvatarStep(),
        this.createBioStep(),
        this.createFollowPacksStep(),
        this.createLightningStep(),
        this.createDoneStep(),
      ];
    }

    // Relays are no longer a wizard step — most beginners can't judge which
    // relay does what. Seed sensible defaults (changeable later in Settings):
    // static pool fallback as read/write content relays + nip40-capable pool
    // relays as the NIP-17 DM inbox. A live pool check (below) then upgrades
    // the selection to relays that are reachable RIGHT NOW.
    this.selectedRelays = FALLBACK_CONTENT_RELAYS.map(url => ({
      url,
      read: true,
      write: true,
    }));
    this.inboxRelays = FALLBACK_INBOX_RELAYS.map(url => ({
      url,
      selected: true,
    }));
    void this.upgradeRelayDefaultsViaLiveCheck();
  }

  /**
   * Live-check the relay pool (before the defaults get used at finish):
   * replaces the static fallback with a RANDOM pair among the REACHABLE
   * pool relays (user decision 2026-12-07, no herding) — content 2 of the
   * reachable entries, inbox 2 of the reachable nip40-capable entries. Only fires while the selection is
   * still exactly the static fallback (restoreProgress may have brought
   * back a user-relevant saved state we must not clobber). Fire-and-
   * forget: the fallback set is live-probed at pool review time, so a
   * probe that never completes (offline) still leaves a sane set.
   */
  private async upgradeRelayDefaultsViaLiveCheck(): Promise<void> {
    const results = await probeRelayReachability(
      RELAY_POOL.map(entry => entry.url)
    );
    // Offline / all unreachable → reachableUrls empty → nothing applied,
    // the static fallback (live-probed at pool review time) stays.
    const isStillFallback =
      this.selectedRelays.length === FALLBACK_CONTENT_RELAYS.length &&
      this.selectedRelays.every(
        (relay, index) => relay.url === FALLBACK_CONTENT_RELAYS[index]
      ) &&
      this.inboxRelays.length === FALLBACK_INBOX_RELAYS.length &&
      this.inboxRelays.every(
        (relay, index) => relay.url === FALLBACK_INBOX_RELAYS[index]
      );
    if (!isStillFallback) return;

    const reachableUrls = RELAY_POOL.map(entry => entry.url).filter(url =>
      results.get(url)
    );
    // Random among the REACHABLE relays (user decision 2026-12-07): every
    // fresh account starts on a different pair — no herding onto the same
    // two relays, the pool stays diversified. Priority order deliberately
    // does NOT apply here (only the guard modal keeps priority).
    const content = shuffle(reachableUrls).slice(0, 2);
    // Inbox: only FUNCTIONALLY verified NIP-17 relays (nip17Verified —
    // kind-1059 write + expiry purge probed; NIP-11 support alone is not
    // evidence, see relayPool.ts 2026-12-08) that are reachable RIGHT NOW.
    const inbox = shuffle(
      RELAY_POOL.filter(
        entry =>
          entry.nip17Verified &&
          entry.supportsNip40 &&
          reachableUrls.includes(entry.url)
      ).map(entry => entry.url)
    ).slice(0, 2);
    if (content.length === 2) {
      this.selectedRelays = content.map(url => ({
        url,
        read: true,
        write: true,
      }));
    }
    if (inbox.length === 2) {
      this.inboxRelays = inbox.map(url => ({ url, selected: true }));
    }

    // The Bio step's relay-set info box may already be on screen (fire-and-
    // forget check) — refresh it so it shows the live-upgraded hosts.
    if (this.steps[this.currentStepIndex]?.id === 'bio') {
      this.renderCurrentStep();
    }
  }

  /**
   * Final relay verification at finish: every content relay must be
   * reachable RIGHT NOW, every inbox relay reachable AND functionally
   * NIP-17-verified (nip17Verified pool flag — kind-1059 write + expiry
   * purge probed, see relayPool.ts). Unreachable entries are replaced
   * from the probed pool subset; this also heals restored/aged sets
   * (restoreProgress never re-checked them). Returns false only when the
   * device is offline (zero reachable pool relays) — nothing can be
   * guaranteed then; the caller warns.
   */
  private async ensureVerifiedRelaySets(): Promise<boolean> {
    const poolUrls = RELAY_POOL.map(entry => entry.url);
    const results = await probeRelayReachability(poolUrls);
    const reachable = new Set(poolUrls.filter(url => results.get(url)));
    if (reachable.size === 0) return false;

    // Content (read/write): keep what answers, replace the rest from any
    // reachable pool relay not already selected.
    const keptContent = this.selectedRelays.filter(relay =>
      reachable.has(relay.url)
    );
    const contentCandidates = [...reachable].filter(
      url => !keptContent.some(relay => relay.url === url)
    );
    this.selectedRelays = [
      ...keptContent,
      ...shuffle(contentCandidates)
        .slice(0, 2 - keptContent.length)
        .map(url => ({ url, read: true, write: true })),
    ];

    // Inbox: keep reachable + verified entries, replace the rest from the
    // verified ∩ reachable subset (random — same no-herding rule).
    const verifiedReachable = RELAY_POOL.filter(
      entry =>
        entry.nip17Verified && entry.supportsNip40 && reachable.has(entry.url)
    ).map(entry => entry.url);
    const keptInbox = this.inboxRelays.filter(
      relay => reachable.has(relay.url) && verifiedReachable.includes(relay.url)
    );
    const inboxCandidates = verifiedReachable.filter(
      url => !keptInbox.some(relay => relay.url === url)
    );
    this.inboxRelays = [
      ...keptInbox,
      ...shuffle(inboxCandidates)
        .slice(0, 2 - keptInbox.length)
        .map(url => ({ url, selected: true })),
    ];
    return true;
  }

  /**
   * Show the wizard fullscreen, hiding the main app layout.
   *
   * @param urlStep the `/setup/:step` URL param — one URL per step
   * (docs/todos/wizard-step-urls.md). Absent (bare `/setup`) = step 1.
   * Deep links clamp to the saved progress: a later step has no state yet,
   * so a fresh account always lands on step 1.
   */
  public show(urlStep?: string): void {
    const app = document.getElementById('app');
    if (!app) return;

    // Remount guard: browser back/forward re-dispatches profile-setup while
    // the previous instance is still in the DOM — tear it down first.
    AccountSetupWizard.activeInstance?.destroy();
    AccountSetupWizard.activeInstance = this;

    // Hide all existing app children (MainLayout etc.)
    this.originalAppContent = Array.from(app.children) as HTMLElement[];
    this.originalAppContent.forEach(el => (el.style.display = 'none'));

    // Create fullscreen wizard container
    this.container = document.createElement('div');
    this.container.className = 'wizard-fullscreen';
    app.appendChild(this.container);

    // Route-leave guard: when the routed view leaves setup-view (browser
    // back past step 1, or any other navigation), the fullscreen overlay
    // must not linger — destroy like Cancel would.
    this.routeLeaveListener = (event: Event): void => {
      const view = (event as CustomEvent<{ view: string }>).detail?.view;
      if (view && view !== 'setup-view') this.destroy();
    };
    window.addEventListener('router:view-changed', this.routeLeaveListener);

    this.restoreProgress();

    const parsed = parseWizardUrlParam(urlStep, this.steps.length);
    if (parsed) {
      // Deep link: clamp to the saved progress (walk-back is fine, skip
      // ahead is not — the later steps have no state yet).
      this.currentStepIndex = Math.min(parsed.stepIndex, this.currentStepIndex);
      // Pack deep link survives only when the step was NOT clamped — the
      // pack lives on its step; a clamped step is an earlier one.
      this.pendingPackNaddr =
        parsed.stepIndex <= this.currentStepIndex ? parsed.packNaddr : null;
    } else {
      // Bare `/setup` means step 1.
      this.currentStepIndex = 0;
      this.pendingPackNaddr = null;
    }

    // Canonicalize the URL to the step actually shown (replace, no new
    // history entry — same pattern as the note-URL canonicalization). The
    // pack URL is kept so the pack detail stays deep-linkable.
    this.syncStepUrl(true, this.pendingPackNaddr);

    this.renderCurrentStep();
  }

  /**
   * Remove wizard and restore main app layout
   */
  private destroy(): void {
    if (AccountSetupWizard.activeInstance === this) {
      AccountSetupWizard.activeInstance = null;
    }
    if (this.routeLeaveListener) {
      window.removeEventListener(
        'router:view-changed',
        this.routeLeaveListener
      );
      this.routeLeaveListener = null;
    }

    this.avatarUploader?.cleanup();
    this.avatarUploader = null;

    // Clear key material from memory
    this.currentKeypair = null;

    if (this.container) {
      this.container.remove();
      this.container = null;
    }

    // Restore original app content
    this.originalAppContent.forEach(el => (el.style.display = ''));
    this.originalAppContent = [];
  }

  private renderCurrentStep(): void {
    if (!this.container) return;

    // Cleanup previous avatar uploader
    this.avatarUploader?.cleanup();
    this.avatarUploader = null;

    const step = this.steps[this.currentStepIndex]!;

    // Build fullscreen layout: logo + content + nav
    this.container.innerHTML = '';

    // Logo
    const logo = document.createElement('div');
    logo.className = 'wizard-logo';
    logo.innerHTML = '<span class="nn-logo">NoorNote</span>'; // i18n-ok (brand)
    this.container.appendChild(logo);

    // Inner content wrapper (max-width centered)
    const inner = document.createElement('div');
    inner.className = 'wizard-inner';

    // Progress indicator
    const progress = this.renderProgress();
    inner.appendChild(progress);

    // Step content
    const content = step.render();
    content.classList.add('wizard-step-content');
    inner.appendChild(content);

    // Navigation (not on Done step)
    if (step.id !== 'done') {
      const nav = this.renderNavigation(step);
      inner.appendChild(nav);
    }

    this.container.appendChild(inner);

    // Setup avatar uploader listeners after DOM insertion
    if (step.id === 'avatar') {
      const avatarUploader = this.avatarUploader as ImageUploader | null;
      if (avatarUploader) {
        const section = this.container.querySelector(
          '.wizard-avatar-upload-section'
        );
        if (section) {
          avatarUploader.setupEventListeners(section as HTMLElement);
        }
      }
    }
  }

  private renderProgress(): HTMLElement {
    const el = document.createElement('div');
    el.className = 'wizard-progress';

    const contentSteps = this.steps.filter(
      s => s.id !== 'welcome' && s.id !== 'done'
    );
    const currentContentIndex = contentSteps.findIndex(
      s => s.id === this.steps[this.currentStepIndex]!.id
    );

    el.innerHTML = contentSteps
      .map((step, i) => {
        const state =
          i < currentContentIndex
            ? 'completed'
            : i === currentContentIndex
              ? 'active'
              : 'upcoming';
        return `<div class="wizard-progress-dot wizard-progress-dot--${state}" title="${_(step.title)}"></div>`;
      })
      .join('<div class="wizard-progress-line"></div>');

    return el;
  }

  private renderNavigation(step: WizardStep): HTMLElement {
    const nav = document.createElement('div');
    nav.className = 'wizard-nav l-row--split';

    const isFirst = this.currentStepIndex === 0;
    const isRequired = step.required;
    const showSkip = !isRequired && step.id !== 'welcome';

    const navLeft = document.createElement('div');
    navLeft.className = 'wizard-nav-left';

    // Cancel button — always visible on all steps
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn-v2 btn-v2--outline';
    cancelBtn.textContent = _('Cancel');
    cancelBtn.addEventListener('click', () => this.cancelWizard());
    navLeft.appendChild(cancelBtn);

    if (!isFirst) {
      // Restart button (only show after first step)
      const restartBtn = document.createElement('button');
      restartBtn.className = 'btn-v2 btn-v2--outline';
      restartBtn.textContent = _('Restart');
      restartBtn.addEventListener('click', () => this.restartWizard());
      navLeft.appendChild(restartBtn);
    }

    if (showSkip) {
      const skipBtn = document.createElement('button');
      skipBtn.className = 'btn-v2 btn-v2--outline';
      skipBtn.textContent = _('Skip');
      skipBtn.addEventListener('click', () => this.goToNextStep());
      navLeft.appendChild(skipBtn);
    }
    nav.appendChild(navLeft);

    const navRight = document.createElement('div');
    navRight.className = 'wizard-nav-right';

    if (!isFirst) {
      const prevBtn = document.createElement('button');
      prevBtn.className = 'btn-v2 btn-v2--outline';
      prevBtn.textContent = _('Previous');
      prevBtn.addEventListener('click', () => this.goToPreviousStep());
      navRight.appendChild(prevBtn);
    }

    const nextBtn = document.createElement('button');
    nextBtn.className = 'btn-v2 btn-v2--filled';
    nextBtn.textContent = _('Next');
    // Set initial state based on validation (after a microtask to let render complete)
    if (isRequired && !step.confirmSkip) {
      nextBtn.disabled = true;
      setTimeout(() => {
        nextBtn.disabled = !step.validate();
      }, 0);
    }
    nextBtn.setAttribute('data-wizard-action', 'next');
    nextBtn.addEventListener('click', async () => {
      if (step.validate()) {
        step.collect();
        this.goToNextStep();
      } else if (step.confirmSkip) {
        // Step is technically required but skippable after an informational
        // confirmation (the Lightning wallet step on every platform).
        const proceed = await step.confirmSkip();
        if (proceed) {
          step.collect();
          this.goToNextStep();
        }
      }
    });
    navRight.appendChild(nextBtn);

    nav.appendChild(navRight);

    return nav;
  }

  private goToNextStep(): void {
    const currentStep = this.steps[this.currentStepIndex]!;
    if (currentStep.id !== 'done') {
      currentStep.collect();
    }

    if (this.currentStepIndex < this.steps.length - 1) {
      this.currentStepIndex++;
      this.saveProgress();
      // Forward: real history entry (browser Back walks the steps).
      this.syncStepUrl();
      this.renderCurrentStep();
    }
  }

  private goToPreviousStep(): void {
    this.steps[this.currentStepIndex]!.collect();

    if (this.currentStepIndex > 0) {
      this.currentStepIndex--;
      this.saveProgress();
      // Backward: replace in place — otherwise Next/Prev ping-pong piles
      // up duplicate step entries; the forward entries are already real.
      this.syncStepUrl(true);
      this.renderCurrentStep();
    }
  }

  /**
   * Build the wizard URL for the current step (docs/todos/wizard-step-urls.md).
   * Optional pack naddr appends the pack deep-link segment; on step 1 it
   * forces the explicit `step1` segment (`/setup/<naddr>` would parse as a
   * step param).
   */
  private stepPath(packNaddr?: string | null): string {
    const seg =
      this.currentStepIndex === 0 && !packNaddr
        ? ''
        : `step${this.currentStepIndex + 1}`;
    return ['/setup', seg, packNaddr ?? null].filter(Boolean).join('/');
  }

  /**
   * Mirror the current step into the URL (docs/todos/wizard-step-urls.md).
   * Step changes push a REAL history entry (`Router.pushUrl` — no view
   * remount; browser back/forward walk the steps). The initial align after
   * a mount canonicalizes in place instead (`replace` — no new entry).
   */
  private syncStepUrl(
    replace: boolean = false,
    packNaddr?: string | null
  ): void {
    const path = this.stepPath(packNaddr);
    if (replace) {
      this.router.replaceUrl(path);
    } else {
      this.router.pushUrl(path);
    }
  }

  // ─── Persistence ──────────────────────────────────────────

  private saveProgress(): void {
    this.storage.set(StorageKeys.WIZARD_PROGRESS, {
      stepIndex: this.currentStepIndex,
      profileData: this.profileData,
      avatarChoices: this.avatarChoices,
      selectedRelays: this.selectedRelays,
      inboxRelays: this.inboxRelays,
    });
  }

  private restoreProgress(): void {
    const saved = this.storage.get<{
      stepIndex: number;
      profileData: Partial<ProfileMetadata>;
      avatarChoices: string[];
      selectedRelays?: WizardRelay[];
      inboxRelays?: WizardInboxRelay[];
    } | null>(StorageKeys.WIZARD_PROGRESS, null);

    if (saved) {
      this.currentStepIndex = saved.stepIndex;
      this.profileData = saved.profileData;
      if (saved.avatarChoices?.length) {
        this.avatarChoices = saved.avatarChoices;
      }
      if (saved.selectedRelays?.length) {
        this.selectedRelays = saved.selectedRelays;
      }
      if (saved.inboxRelays?.length) {
        this.inboxRelays = saved.inboxRelays;
      }
    } else {
      this.currentStepIndex = 0;
      this.profileData = {};
    }
  }

  private clearProgress(): void {
    this.storage.remove(StorageKeys.WIZARD_PROGRESS);
  }

  /**
   * Informational confirmation shown when the user tries to advance past the
   * Lightning wallet step without having connected a wallet. Returns true to
   * skip the step, false to stay. Used on all platforms (Rizful step on Web,
   * Lightning step on Desktop/Android).
   */
  private async confirmSkipWallet(): Promise<boolean> {
    const { ModalService } = await import('../../services/ModalService');
    return ModalService.getInstance().confirm({
      title: _('Set Up Wallet Later?'),
      message: _(
        'A Lightning wallet lets you send and receive Zaps. You can set one up anytime later in Settings, but we recommend starting with a working wallet so you can zap right away.'
      ),
      confirmText: _('Skip for now'),
      cancelText: _('Go back'),
    });
  }

  private async cancelWizard(): Promise<void> {
    const { ModalService } = await import('../../services/ModalService');
    const modalService = ModalService.getInstance();

    const content = document.createElement('div');
    content.innerHTML = `
      <p>${_('Are you sure? All your inputs and your keypair will be discarded.')}</p>
      <div style="display: grid; grid-auto-flow: column; gap: 12px; justify-content: end; margin-top: 24px;">
        <button class="btn-v2 btn-v2--outline" data-action="no">${_("No, don't cancel")}</button>
        <button class="btn-v2 btn-v2--filled" data-action="yes">${_('Yes')}</button>
      </div>
    `;

    content
      .querySelector('[data-action="no"]')!
      .addEventListener('click', () => {
        modalService.hide();
      });

    content
      .querySelector('[data-action="yes"]')!
      .addEventListener('click', async () => {
        modalService.hide();

        const pubkey = this.authService.getCurrentUser()?.pubkey;

        // Clear wizard localStorage
        this.clearProgress();
        this.storage.remove(StorageKeys.NEEDS_PROFILE_SETUP);
        // Follows are written live through the shared member-list renderer
        // — discard them with the account.
        this.storage.remove(StorageKeys.FOLLOWS);

        if (pubkey) {
          // Remove keypair from NoorSigner filesystem (desktop only)
          if (platform.isDesktop) {
            try {
              const { hexToNpub } = await import('../../helpers/nip19');
              const npub = hexToNpub(pubkey);
              if (npub) {
                await window.electronAPI!.removeNoorSignerAccount(npub);
              }
            } catch (e) {
              console.debug(
                '[AccountSetupWizard] Failed to remove NoorSigner account files:',
                e
              );
            }
          }

          // Remove from localStorage + sign out
          await this.authService.removeStoredAccount(pubkey);

          // Switch to previous account if one exists
          const { AccountStorageService } = await import(
            '../../services/AccountStorageService'
          );
          const accounts = AccountStorageService.getInstance().getAccounts();
          if (accounts.length > 0) {
            await this.authService.switchAccount(accounts[0]!.pubkey);
          }
        }

        this.destroy();
        this.router.navigate('/welcome');
      });

    modalService.show({
      title: _('Cancel Setup'),
      content,
      width: '400px',
      height: 'auto',
      closeOnOverlay: true,
      closeOnEsc: true,
    });
  }

  private restartWizard(): void {
    this.clearProgress();
    this.currentStepIndex = 0;
    this.profileData = {};
    this.avatarChoices = [];
    this.selectedRelays = [];
    this.inboxRelays = [];
    this.followPacks = [];
    this.followPacksLoaded = false;
    this.followPackView = 'grid';
    this.selectedPackIndex = -1;
    this.packNaddrs = [];
    this.pendingPackNaddr = null;
    this.followedSet = null;
    this.syncStepUrl();
    this.renderCurrentStep();
  }

  private updateNextButtonState(enabled: boolean): void {
    const btn = document.querySelector(
      '[data-wizard-action="next"]'
    ) as HTMLButtonElement;
    if (btn) btn.disabled = !enabled;
  }

  // ─── Step Definitions ──────────────────────────────────────

  // ─── Account Creation Steps ────────────────────────────────────

  /**
   * Step: Generate keypair (Both platforms)
   */
  private createKeypairStep(): WizardStep {
    return {
      id: 'keypair',
      title: _('Keypair'),
      required: true,
      render: () => {
        // Generate keypair if not already done
        if (!this.currentKeypair) {
          const secretKey = generateSecretKey();
          const privateKeyHex = bytesToHex(secretKey);
          const publicKeyHex = getPublicKey(secretKey);
          secretKey.fill(0); // Zero out raw key material
          this.currentKeypair = {
            nsec: encodeNsec(privateKeyHex),
            npub: encodeNpub(publicKeyHex),
            privateKeyHex,
            publicKeyHex,
          };
        }

        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Your Nostr Identity'),
          _(
            'Your Nostr identity is a cryptographic key pair. The private key (nsec) is your password. The public key (npub) is your username.'
          )
        );

        el.innerHTML += `
          <div class="wizard-keypair-display">
            <div class="wizard-keypair-item wizard-keypair-item--critical">
              <label>${_('Private Key (nsec) - KEEP THIS SECRET!')}</label>
              <div class="wizard-input-row">
                <input type="text" class="input input--monospace" value="${this.currentKeypair.nsec}" readonly data-key="nsec" />
                <button class="btn-v2 btn-v2--filled" data-action="copy-nsec">${_('Copy')}</button>
              </div>
            </div>

            <div class="wizard-keypair-item">
              <label>${_('Public Key (npub) - Your username')}</label>
              <div class="wizard-input-row">
                <input type="text" class="input input--monospace" value="${this.currentKeypair.npub}" readonly data-key="npub" />
                <button class="btn-v2 btn-v2--filled" data-action="copy-npub">${_('Copy')}</button>
              </div>
            </div>
          </div>

          <div class="wizard-keypair-actions">
            <button class="btn-v2 btn-v2--outline" data-action="regenerate">${_('Regenerate Keys')}</button>
          </div>
        `;

        // Setup listeners
        setTimeout(() => this.setupKeypairListeners(), 0);

        return el;
      },
      validate: () => !!this.currentKeypair,
      collect: () => {},
    };
  }

  /**
   * Setup listeners for keypair step
   */
  private setupKeypairListeners(): void {
    const container = this.container;
    if (!container) return;

    // Copy buttons
    container
      .querySelector('[data-action="copy-nsec"]')
      ?.addEventListener('click', async () => {
        if (this.currentKeypair) {
          try {
            await navigator.clipboard.writeText(this.currentKeypair.nsec);
            ToastService.show(_('nsec copied to clipboard'), 'success');
          } catch {
            ToastService.show(_('Failed to copy'), 'error');
          }
        }
      });

    container
      .querySelector('[data-action="copy-npub"]')
      ?.addEventListener('click', async () => {
        if (this.currentKeypair) {
          try {
            await navigator.clipboard.writeText(this.currentKeypair.npub);
            ToastService.show(_('npub copied to clipboard'), 'success');
          } catch {
            ToastService.show(_('Failed to copy'), 'error');
          }
        }
      });

    // Regenerate
    container
      .querySelector('[data-action="regenerate"]')
      ?.addEventListener('click', () => {
        const secretKey = generateSecretKey();
        const privateKeyHex = bytesToHex(secretKey);
        const publicKeyHex = getPublicKey(secretKey);
        secretKey.fill(0); // Zero out raw key material
        this.currentKeypair = {
          nsec: encodeNsec(privateKeyHex),
          npub: encodeNpub(publicKeyHex),
          privateKeyHex,
          publicKeyHex,
        };
        this.backupConfirmed = false;

        const nsecInput = container.querySelector(
          '[data-key="nsec"]'
        ) as HTMLInputElement;
        const npubInput = container.querySelector(
          '[data-key="npub"]'
        ) as HTMLInputElement;
        if (nsecInput) nsecInput.value = this.currentKeypair.nsec;
        if (npubInput) npubInput.value = this.currentKeypair.npub;

        ToastService.show(_('New keypair generated'), 'success');
      });

    // Keypair is already generated, enable Next button
    if (this.currentKeypair) {
      this.updateNextButtonState(true);
    }
  }

  /**
   * Step: Download backup (Both platforms)
   */
  private createBackupStep(): WizardStep {
    return {
      id: 'backup',
      title: _('Backup'),
      required: true,
      render: () => {
        const el = document.createElement('div');

        this.renderStepHeader(
          el,
          _('Save Your Backup'),
          _(
            'Download a backup of your keypair. If you lose this, you lose access forever. You will paste this nsec into Sidecar in the next step.'
          )
        );

        el.innerHTML += `
          <div class="wizard-backup-warning">
            <p><strong>${_('There is no password recovery.')}</strong></p>
            <p>${_('If you lose your private key, you lose access to your account forever. No one can help you recover it, not even us.')}</p>
          </div>

          <div class="wizard-extension-action">
            <button class="btn-v2 btn-v2--filled" data-action="download-backup">
              ${_('Download Backup')}
            </button>
            <p class="wizard-hint">${_('Save this file in a secure location')}</p>
          </div>

          <div class="wizard-backup-confirmation">
            <label class="nn-checkbox">
              <input type="checkbox" data-action="confirm-backup" ${this.backupConfirmed ? 'checked' : ''} />
              <span>${_('I have downloaded and saved my backup')}</span>
            </label>
          </div>
        `;

        // Setup listeners
        setTimeout(() => this.setupBackupListeners(), 0);

        return el;
      },
      validate: () => this.backupConfirmed,
      collect: () => {},
    };
  }

  /**
   * Setup listeners for backup step
   */
  private setupBackupListeners(): void {
    const container = this.container;
    if (!container) return;

    // Download backup
    container
      .querySelector('[data-action="download-backup"]')
      ?.addEventListener('click', () => this.downloadBackup());

    // Confirmation checkbox
    const confirmCheckbox = container.querySelector(
      '[data-action="confirm-backup"]'
    ) as HTMLInputElement;
    if (confirmCheckbox) {
      confirmCheckbox.addEventListener('change', () => {
        this.backupConfirmed = confirmCheckbox.checked;
        this.updateNextButtonState(this.backupConfirmed);
      });
    }
  }

  /**
   * Download backup file (platform-aware)
   */
  private async downloadBackup(): Promise<void> {
    if (!this.currentKeypair) return;

    let content = `NOSTR ACCOUNT BACKUP
====================
Generated: ${new Date().toISOString()}

PRIVATE KEY (nsec) - KEEP THIS SECRET!
${this.currentKeypair.nsec}

PUBLIC KEY (npub) - Your username
${this.currentKeypair.npub}
`;

    content += `
IMPORTANT:
- Your private key IS your account
- There is NO password recovery
- If you lose this file, you lose access forever
- Store this file in a secure location
`;

    const defaultFileName = `nostr-backup-${this.currentKeypair.npub.slice(0, 12)}.txt`;

    try {
      if (platform.isElectron) {
        // Electron Desktop: Use native save dialog
        const filePath = await window.electronAPI!.saveFileDialog({
          defaultPath: defaultFileName,
          filters: [{ name: 'Text Files', extensions: ['txt'] }],
        });

        if (filePath) {
          await window.electronAPI!.writeTextFile(filePath, content);
          ToastService.show(_('Backup saved'), 'success');
        }
      } else if ('showSaveFilePicker' in window) {
        // Web: File System Access API
        // File System Access API (Chromium only) — typed in window-globals.d.ts
        const handle = await window.showSaveFilePicker!({
          suggestedName: defaultFileName,
          types: [
            { description: 'Text Files', accept: { 'text/plain': ['.txt'] } },
          ],
        });
        const writable = await handle.createWritable();
        await writable.write(content);
        await writable.close();
        ToastService.show(_('Backup saved'), 'success');
      } else {
        // Fallback: Direct download
        const blob = new Blob([content], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultFileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        ToastService.show(_('Backup saved to Downloads folder'), 'success');
      }
    } catch (error) {
      console.error('Failed to save backup:', error);
      ToastService.show(_('Failed to save backup'), 'error');
    }
  }

  /**
   * Step: Import to NoorSigner (Desktop only)
   */
  private createNoorSignerImportStep(): WizardStep {
    return {
      id: 'noorsigner',
      title: 'NoorSigner', // i18n-ok (brand)
      required: true,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Secure Your Key with NoorSigner'),
          _(
            'NoorSigner is a local key manager that runs on your machine. Your private key never leaves your computer.'
          )
        );

        el.innerHTML += `
          <div class="wizard-info-box">
            <p>${_('Your nsec will be securely stored by NoorSigner:')}</p>
            <ul>
              <li>${_('Encrypted with AES-256')}</li>
              <li>${_('Stored locally at <code>~/.noorsigner/accounts/</code>')}</li>
              <li>${_('Never transmitted over the internet')}</li>
              <li>${_("You'll set a password to unlock it")}</li>
            </ul>
          </div>

          <div class="wizard-extension-action">
            <button class="btn-v2 btn-v2--filled" data-action="import-noorsigner">
              ${_('Import to NoorSigner')}
            </button>
            <p class="wizard-hint">${_("You'll set a password in the next dialog")}</p>
          </div>

          <div class="wizard-status" data-status></div>
        `;

        // Setup listeners
        setTimeout(() => this.setupNoorSignerListeners(), 0);

        return el;
      },
      validate: () => !!this.authService.getCurrentUser(),
      collect: () => {},
    };
  }

  /**
   * Setup listeners for NoorSigner import step
   */
  private setupNoorSignerListeners(): void {
    const container = this.container;
    if (!container || !this.currentKeypair) return;

    const importBtn = container.querySelector(
      '[data-action="import-noorsigner"]'
    );
    const statusEl = container.querySelector('[data-status]') as HTMLElement;

    if (importBtn) {
      importBtn.addEventListener('click', async () => {
        const { ImportToNoorSignerModal } = await import(
          '../modals/ImportToNoorSignerModal'
        );

        const modal = new ImportToNoorSignerModal({
          nsec: this.currentKeypair!.nsec,
          npub: this.currentKeypair!.npub,
          onSuccess: async () => {
            localStorage.setItem(GLOBAL_KEY_HAS_KEY, 'true');

            // Auto-login
            try {
              const result = await this.authService.authenticateWithKeySigner();
              if (result.success && result.pubkey) {
                // Set NEEDS_PROFILE_SETUP flag
                this.storage.setForPubkey(
                  StorageKeys.NEEDS_PROFILE_SETUP,
                  result.pubkey,
                  true
                );
                ToastService.show(_('Logged in!'), 'success');
                this.updateNextButtonState(true);
                // Auto-advance to next step
                this.goToNextStep();
              } else {
                if (statusEl)
                  statusEl.textContent = result.error || _('Login failed');
              }
            } catch (error) {
              if (statusEl) statusEl.textContent = _('Login failed');
            }
          },
          onCancel: () => {},
        });
        modal.show();
      });
    }
  }

  /**
   * Step: Install Sidecar and import the nsec (Web only)
   */
  private createSidecarStep(): WizardStep {
    return {
      id: 'sidecar',
      title: 'Sidecar', // i18n-ok (technical name)
      required: true,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Set up Sidecar'),
          _(
            'Sidecar is a browser extension that keeps your key encrypted on this device and signs events for you, so no website ever sees your nsec.'
          )
        );

        el.innerHTML += `
          <div class="wizard-extension-action">
            <a href="https://chromewebstore.google.com/detail/sidecar-a-classy-nostr-si/moimlikilhheabdafocpmneehpblhiln" target="_blank" rel="noopener noreferrer" class="btn-v2 btn-v2--filled">
              ${_('Install Sidecar')}
            </a>
            <p class="wizard-hint">${_('Opens the Chrome Web Store in a new tab')}</p>
          </div>

          <div class="nn-carousel nn-carousel--sidecar">
            <div class="nn-carousel-slides">
              <div class="nn-carousel-slide active" data-slide="0">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-01.png" alt="${_('Add Sidecar to Chrome')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Click <strong>"Add to Chrome"</strong> to install Sidecar')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="1">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-02.png" alt="${_('Sidecar installed')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Installed, your Nostr signer is ready')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="2">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-03.png" alt="${_('Pin Sidecar')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Open the <strong>puzzle-piece menu</strong> and pin Sidecar')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="3">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-04.png" alt="${_('Sidecar pinned')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Sidecar now stays in your toolbar')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="4">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-05.png" alt="${_('Set a PIN')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Click it, set a <strong>PIN or passphrase</strong> (min. 4 characters), then <strong>"Create keystore"</strong>')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="5">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-05a.png" alt="${_('Choose the auto-lock period')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Choose a time when auto-lock applies. This means, you have to enter your pin again after that period.')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="6">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-05b.png" alt="${_('Auto-lock options')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('If only you have access to your computer, you can also choose <strong>"When browser closes"</strong>')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="7">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-06.png" alt="${_('Import nsec')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Click <strong>"Import nsec"</strong>')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="8">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-07.png" alt="${_('Paste nsec')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Paste your <strong>nsec</strong>, copied in step 1 or from your backup file')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="9">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-08.png" alt="${_('Import account')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Sidecar loads your profile, click <strong>"Import account"</strong>')}</p>
              </div>
              <div class="nn-carousel-slide" data-slide="10">
                <img src="${import.meta.env.BASE_URL}images/sidecar/sidecar-09.png" alt="${_('Sidecar ready')}" class="nn-carousel-image" />
                <p class="nn-carousel-caption">${_('Done. Your identity is in Sidecar, now log in to NoorNote')}</p>
              </div>
            </div>
            <div class="nn-pager nn-pager--center">
              <button class="btn-v2 btn-v2--circle btn-v2--outline" type="button" data-action="prev-slide" disabled aria-label="${_('Previous')}"><svg width="20" height="20"><use href="#icon-caret-left"/></svg></button>
              <button class="btn-v2 btn-v2--circle btn-v2--outline" type="button" data-action="next-slide" aria-label="${_('Next')}"><svg width="20" height="20"><use href="#icon-caret-right"/></svg></button>
            </div>
          </div>
        `;

        // Setup carousel after render
        setTimeout(() => this.setupSidecarCarousel(), 0);

        return el;
      },
      validate: () => true, // Can't verify, trust user
      collect: () => {},
    };
  }

  /**
   * Setup Sidecar carousel navigation and image click handlers
   */
  private setupSidecarCarousel(): void {
    const container = this.container;
    if (!container) return;

    const carousel = container.querySelector(
      '.nn-carousel--sidecar'
    ) as HTMLElement;
    if (carousel) {
      setupCarouselNavigation(carousel);

      // Make images clickable to enlarge
      const images = carousel.querySelectorAll(
        '.nn-carousel-image'
      ) as NodeListOf<HTMLImageElement>;
      const imageSrcs = Array.from(images).map(img => img.src);

      images.forEach((img, index) => {
        img.style.cursor = 'pointer';
        img.addEventListener('click', () => {
          getImageViewer().open({ images: imageSrcs, initialIndex: index });
        });
      });
    }
  }

  /**
   * Step: Login with extension (Web only)
   */
  private createLoginStep(): WizardStep {
    return {
      id: 'login',
      title: _('Login'),
      required: true,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Login'),
          _(
            'Everything is set up! Click below to log in with your new account.'
          )
        );

        el.innerHTML += `
          <div class="wizard-extension-action">
            <button class="btn-v2 btn-v2--filled" data-action="login-extension">
              ${_('Login with Extension')}
            </button>
            <p class="wizard-hint">${_('Sidecar will ask you to confirm')}</p>
          </div>

          <div class="wizard-status" data-status></div>
        `;

        // Setup listeners
        setTimeout(() => this.setupLoginListeners(), 0);

        return el;
      },
      validate: () => !!this.authService.getCurrentUser(),
      collect: () => {},
    };
  }

  /**
   * Setup listeners for login step
   */
  private setupLoginListeners(): void {
    const container = this.container;
    if (!container) return;

    const loginBtn = container.querySelector(
      '[data-action="login-extension"]'
    ) as HTMLButtonElement;
    const statusEl = container.querySelector('[data-status]') as HTMLElement;

    if (loginBtn) {
      loginBtn.addEventListener('click', async () => {
        loginBtn.disabled = true;
        loginBtn.textContent = _('Connecting...');

        try {
          const result = await this.authService.authenticate();

          if (result.success && result.pubkey) {
            // Set NEEDS_PROFILE_SETUP flag
            this.storage.setForPubkey(
              StorageKeys.NEEDS_PROFILE_SETUP,
              result.pubkey,
              true
            );

            localStorage.setItem(GLOBAL_KEY_HAS_KEY, 'true');
            ToastService.show(_('Logged in!'), 'success');
            this.updateNextButtonState(true);
            // Auto-advance to next step
            this.goToNextStep();
          } else {
            if (statusEl)
              statusEl.textContent = result.error || _('Login failed');
            loginBtn.disabled = false;
            loginBtn.textContent = _('Login with Extension');
          }
        } catch (error) {
          if (statusEl) statusEl.textContent = _('Login failed');
          loginBtn.disabled = false;
          loginBtn.textContent = _('Login with Extension');
        }
      });
    }
  }

  // ─── Profile Setup Steps ──────────────────────────────────────

  private createUsernameStep(): WizardStep {
    return {
      id: 'username',
      title: _('Username'),
      required: true,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Choose a Username'),
          _(
            'Your username is how others will find and mention you. Pick one of these or type your own.'
          )
        );

        // Suggestion chips
        const chipsContainer = document.createElement('div');
        chipsContainer.className = 'wizard-username-suggestions';

        const renderChips = () => {
          chipsContainer.innerHTML = '';
          const names = Array.from({ length: 6 }, () =>
            generateRandomUsername()
          );
          names.forEach(name => {
            const chip = document.createElement('button');
            chip.className = 'wizard-suggestion-chip';
            chip.textContent = name;
            chip.addEventListener('click', () => {
              const input = this.container?.querySelector(
                '#name'
              ) as HTMLInputElement;
              if (input) {
                input.value = name;
                input.dispatchEvent(new Event('input'));
              }
              chipsContainer
                .querySelectorAll('.wizard-suggestion-chip')
                .forEach(c => c.classList.remove('active'));
              chip.classList.add('active');
            });
            chipsContainer.appendChild(chip);
          });
        };
        renderChips();
        el.appendChild(chipsContainer);

        // Suggest more button
        const suggestBtn = document.createElement('button');
        suggestBtn.className =
          'btn-v2 btn-v2--outline wizard-username-regenerate';
        suggestBtn.textContent = _('Suggest more usernames');
        suggestBtn.addEventListener('click', () => renderChips());
        el.appendChild(suggestBtn);

        // Username field
        const usernameField = renderUsernameField(this.profileData.name || '');
        el.appendChild(usernameField);

        // Listen for input to enable/disable Next
        setTimeout(() => {
          const input = this.container?.querySelector(
            '#name'
          ) as HTMLInputElement;
          if (input) {
            input.addEventListener('input', () => {
              this.updateNextButtonState(input.value.trim().length > 0);
              chipsContainer
                .querySelectorAll('.wizard-suggestion-chip')
                .forEach(c => c.classList.remove('active'));
            });
            this.updateNextButtonState(input.value.trim().length > 0);
          }
        }, 0);

        return el;
      },
      validate: () => {
        const input = this.container?.querySelector(
          '#name'
        ) as HTMLInputElement;
        return !!input && input.value.trim().length > 0;
      },
      collect: () => {
        const nameInput = this.container?.querySelector(
          '#name'
        ) as HTMLInputElement;
        if (nameInput) this.profileData.name = nameInput.value.trim();
      },
    };
  }

  private createAvatarStep(): WizardStep {
    return {
      id: 'avatar',
      title: _('Avatar'),
      required: true,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Add a Profile Picture'),
          _('Upload your own or choose one below.')
        );

        // Upload section
        const uploadSection = document.createElement('div');
        uploadSection.className = 'wizard-avatar-upload-section';

        this.avatarUploader = new ImageUploader({
          ...(this.profileData.picture && {
            currentUrl: this.profileData.picture,
          }),
          onUploadSuccess: url => {
            this.profileData.picture = url;
            this.updateNextButtonState(true);
            this.container
              ?.querySelectorAll('.wizard-default-avatar')
              .forEach(a => a.classList.remove('active'));
          },
          mediaType: 'avatar',
          className: 'wizard-avatar-uploader',
        });

        uploadSection.innerHTML = this.avatarUploader.render();
        el.appendChild(uploadSection);

        const divider = document.createElement('div');
        divider.className = 'auth-divider';
        divider.innerHTML = `<span>${_('or choose one')}</span>`;
        el.appendChild(divider);

        // DiceBear avatar grid
        if (this.avatarChoices.length === 0) {
          this.avatarChoices = generateRandomAvatars(8);
        }

        const grid = document.createElement('div');
        grid.className = 'wizard-avatar-grid';
        this.renderAvatarGrid(grid);
        el.appendChild(grid);

        // Regenerate button
        const regenBtn = document.createElement('button');
        regenBtn.className = 'btn-v2 btn-v2--outline wizard-avatar-regenerate';
        regenBtn.textContent = _('Show different avatars');
        regenBtn.addEventListener('click', () => {
          this.avatarChoices = generateRandomAvatars(8);
          this.renderAvatarGrid(grid);
        });
        el.appendChild(regenBtn);

        setTimeout(() => {
          this.updateNextButtonState(!!this.profileData.picture);
        }, 0);

        return el;
      },
      validate: () => !!this.profileData.picture,
      collect: () => {},
    };
  }

  private renderAvatarGrid(grid: HTMLElement): void {
    grid.innerHTML = '';
    this.avatarChoices.forEach(url => {
      const avatarBtn = document.createElement('button');
      avatarBtn.className = 'wizard-default-avatar';
      if (this.profileData.picture === url) avatarBtn.classList.add('active');
      avatarBtn.innerHTML = `<img src="${url}" alt="${_('Avatar')}" />`;
      avatarBtn.addEventListener('click', () => {
        this.profileData.picture = url;
        this.updateNextButtonState(true);
        grid
          .querySelectorAll('.wizard-default-avatar')
          .forEach(a => a.classList.remove('active'));
        avatarBtn.classList.add('active');
        // Update uploader preview
        const preview = this.container?.querySelector(
          '.wizard-avatar-upload-section [data-preview]'
        ) as HTMLElement;
        if (preview)
          preview.style.backgroundImage = `url('${escapeCssUrl(url)}')`;
      });
      grid.appendChild(avatarBtn);
    });
  }

  private createBioStep(): WizardStep {
    return {
      id: 'bio',
      title: _('Bio'),
      required: false,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Tell Us About Yourself'),
          _(
            'A short bio helps others get to know you. You can always change this later.'
          )
        );

        const bioField = renderBioField(this.profileData.about || '');
        el.appendChild(bioField);

        // Static info box: shows the FULL starting relay set — content
        // relays (read + write) and DM inbox relays — and that these are
        // changeable later. Hosts come from the current selection (pool
        // fallback or live-upgraded) — never hard-coded.
        const relayHosts = (relays: { url: string }[]): string[] =>
          relays.map(relay =>
            relay.url.replace(/^wss?:\/\//, '').replace(/\/+$/, '')
          );
        const inboxInfo = document.createElement('div');
        inboxInfo.className = 'wizard-info-box wizard-inbox-info';
        inboxInfo.innerHTML = `
          <p class="wizard-inbox-info__set">
            ${_('Content Relays (Read/Write):')} ${relayHosts(
              this.selectedRelays
            )
              .map(
                host =>
                  `<span class="wizard-inbox-info__relay">${escapeHtml(host)}</span>`
              )
              .join('')}
          </p>
          <p class="wizard-inbox-info__set">
            ${_('DM Inbox relays:')} ${relayHosts(this.inboxRelays)
              .map(
                host =>
                  `<span class="wizard-inbox-info__relay">${escapeHtml(host)}</span>`
              )
              .join('')}
          </p>
          <p class="wizard-inbox-info__note">${_('Changeable anytime under the start page &rarr; Settings.')}</p>
        `;
        el.appendChild(inboxInfo);

        return el;
      },
      validate: () => true,
      collect: () => {
        const textarea = this.container?.querySelector(
          '#about'
        ) as HTMLTextAreaElement;
        if (textarea) this.profileData.about = textarea.value.trim();
      },
    };
  }

  // ─── Follow Packs Step ──────────────────────────────────────

  private createFollowPacksStep(): WizardStep {
    return {
      id: 'follow-packs',
      title: _('Follow'),
      required: false,
      render: () => {
        const el = document.createElement('div');
        el.className = 'wizard-follow-packs';

        // Follow-state cache: rebuilt from the per-account follows list
        // (single source of truth — the member rows write through the
        // shared renderer). null = not loaded yet; one async re-render
        // once it lands (still on this step).
        if (this.followedSet === null) {
          void this.refreshFollowedSet().then(() => {
            if (this.steps[this.currentStepIndex]?.id === 'follow-packs') {
              this.renderCurrentStep();
            }
          });
        }

        if (this.followPackView === 'detail' && this.selectedPackIndex >= 0) {
          this.renderPackDetail(el);
        } else {
          this.renderPackGrid(el);
        }

        return el;
      },
      validate: () => true,
      collect: () => {},
    };
  }

  private renderPackGrid(el: HTMLElement): void {
    const heading = document.createElement('h2');
    heading.textContent = _('Find People to Follow');
    el.appendChild(heading);

    const intro = document.createElement('p');
    intro.className = 'wizard-intro';
    intro.textContent = _(
      'Time to fill your timeline with interesting content. Browse the packs below and follow the people that interest you.'
    );
    el.appendChild(intro);

    const subIntro = document.createElement('p');
    subIntro.className = 'wizard-intro';
    subIntro.innerHTML = _(
      "<em>This is just a start, you'll discover more accounts over time.</em>"
    );
    el.appendChild(subIntro);

    // Duplicate the wizard navigation above the (potentially long) pack list
    // so users can continue without scrolling all the way to the bottom.
    const topNav = this.renderNavigation(this.steps[this.currentStepIndex]!);
    topNav.classList.add('wizard-nav--top');
    el.appendChild(topNav);

    if (this.followedSet !== null && this.followedSet.size > 0) {
      const badge = document.createElement('p');
      badge.className = 'wizard-follow-count';
      badge.textContent = tn(
        'Following %s account',
        'Following %s accounts',
        this.followedSet.size
      );
      el.appendChild(badge);
    }

    const grid = document.createElement('div');
    grid.className = 'follow-packs__grid nn-card-grid';

    if (!this.followPacksLoaded) {
      grid.innerHTML = `<p class="wizard-intro pulsate">${_('Loading follow packs...')}</p>`;
      el.appendChild(grid);
      void this.fetchFollowPacks().then(() => {
        void this.maybeOpenPendingPack().then(handled => {
          if (!handled) this.renderPackCards(grid);
        });
      });
    } else {
      void this.maybeOpenPendingPack().then(handled => {
        if (!handled) this.renderPackCards(grid);
      });
      el.appendChild(grid);
    }
  }

  private renderPackCards(grid: HTMLElement): void {
    grid.innerHTML = '';

    if (this.followPacks.length === 0) {
      grid.innerHTML = `<p class="wizard-intro">${_('No follow packs found. You can skip this step and find people later.')}</p>`;
      return;
    }

    this.followPacks.forEach((pack, index) => {
      const card = document.createElement('div');
      card.className = 'nn-card';
      card.addEventListener('click', () => {
        this.followPackView = 'detail';
        this.selectedPackIndex = index;
        // Pack detail = REAL history entry (browser back returns to the
        // grid — same semantics as a step-forward URL).
        this.router.pushUrl(this.stepPath(this.packNaddrs[index]));
        this.renderCurrentStep();
      });

      const coverWrap = document.createElement('div');
      coverWrap.className = pack.coverImage
        ? 'nn-card__media'
        : 'nn-card__media nn-card__media--empty';
      if (pack.coverImage) {
        const img = document.createElement('img');
        img.src = pack.coverImage;
        img.alt = pack.title;
        coverWrap.appendChild(img);
      }
      card.appendChild(coverWrap);

      const content = document.createElement('div');
      content.className = 'nn-card__content';
      content.innerHTML = `
        <h3>${escapeHtml(pack.title)}</h3>
        <div class="meta">
          <span>${tn('%s user', '%s users', pack.userPubkeys.length)}</span>
        </div>
      `;
      card.appendChild(content);

      grid.appendChild(card);
    });
  }

  private renderPackDetail(el: HTMLElement): void {
    const pack = this.followPacks[this.selectedPackIndex];
    if (!pack) return;

    // Back button
    const backBtn = document.createElement('button');
    backBtn.className = 'btn-v2 btn-v2--outline';
    backBtn.textContent = _('Back to packs');
    backBtn.addEventListener('click', () => {
      this.followPackView = 'grid';
      this.selectedPackIndex = -1;
      // Back to the grid REPLACES the pack URL in place (the open pushed a
      // real entry; replace avoids a growing ping-pong stack, like a
      // step-backward navigation).
      this.router.replaceUrl(this.stepPath());
      this.renderCurrentStep();
    });
    // Back button — right-aligned like Follow All; 1rem below it sits the cover.
    const backRow = document.createElement('div');
    backRow.className = 'l-row--right';
    backRow.style.marginBottom = '1rem';
    backRow.appendChild(backBtn);
    el.appendChild(backRow);

    // Cover
    if (pack.coverImage) {
      const cover = document.createElement('img');
      cover.className = 'follow-packs__detail-cover';
      cover.src = pack.coverImage;
      cover.alt = pack.title;
      el.appendChild(cover);
    }

    // Title + description
    const header = document.createElement('div');
    header.className = 'follow-packs__detail-header';
    header.innerHTML = `
      <h2 class="follow-packs__detail-title">${escapeHtml(pack.title)}</h2>
      ${pack.description ? `<p class="follow-packs__detail-desc">${escapeHtml(pack.description)}</p>` : ''}
    `;
    el.appendChild(header);

    // Follow All button — state derives from the follows list (cache);
    // the listener stays attached so member-row unfollows (in-place
    // updates via the shared renderer) can re-enable it.
    const allFollowed = pack.userPubkeys.every(pk => this.followedSet?.has(pk));
    const followAllBtn = document.createElement('button');
    followAllBtn.className = `btn-v2 ${allFollowed ? 'btn-v2--filled' : 'btn-v2--outline'}`;
    followAllBtn.textContent = allFollowed
      ? _('Following All')
      : _('Follow All (%s)', pack.userPubkeys.length);
    followAllBtn.setAttribute('data-wizard-action', 'follow-all');
    followAllBtn.addEventListener('click', () => {
      if (pack.userPubkeys.every(pk => this.followedSet?.has(pk))) return;
      void (async () => {
        const { getFollowItems, setFollowItems, addMissingFollowItems } =
          await import('../../lists/follows');
        setFollowItems(
          addMissingFollowItems(getFollowItems(), pack.userPubkeys)
        );
        pack.userPubkeys.forEach(pubkey => this.followedSet?.add(pubkey));
        this.renderCurrentStep();
      })();
    });
    // Right-aligned like the pack view's detail actions (.l-row--right).
    const followAllRow = document.createElement('div');
    followAllRow.className = 'l-row--right';
    followAllRow.appendChild(followAllBtn);
    el.appendChild(followAllRow);

    // Member list — the SAME renderer the follow-pack view uses (single
    // source of truth for row markup, follow toggles + last-activity
    // sort). Rows update in place; the wizard mirrors its count badge /
    // Follow-All button off the onToggle hook. linkRows off: routing
    // mid-wizard would mount the profile view underneath the fullscreen
    // wizard container.
    const userList = document.createElement('div');
    userList.className = 'follow-packs__members';
    el.appendChild(userList);
    void import('../../components/follow-packs/renderFollowPackMembers').then(
      ({ renderFollowPackMembers }) =>
        renderFollowPackMembers(pack, userList, {
          linkRows: false,
          onToggle: (pubkey, isFollowing) => {
            // The follows list is already updated by the renderer —
            // mirror the cache and refresh the Follow-All button.
            if (isFollowing) this.followedSet?.add(pubkey);
            else this.followedSet?.delete(pubkey);
            this.syncFollowAllButton(pack);
          },
        })
    );
  }

  /** Mirror the Follow-All button after in-place member-row toggles (the
   * shared renderer updates rows without a wizard re-render). */
  private syncFollowAllButton(pack: FollowPack): void {
    const btn = this.container?.querySelector<HTMLButtonElement>(
      '[data-wizard-action="follow-all"]'
    );
    if (!btn) return;
    const allFollowed = pack.userPubkeys.every(pk => this.followedSet?.has(pk));
    btn.className = `btn-v2 ${allFollowed ? 'btn-v2--filled' : 'btn-v2--outline'}`;
    btn.textContent = allFollowed
      ? _('Following All')
      : _('Follow All (%s)', pack.userPubkeys.length);
  }

  /** Rebuild the follow-state cache from the per-account follows list —
   * the single source of truth (rows write via the shared renderer,
   * Follow All writes directly; the wizard never persists follow state
   * of its own). */
  private async refreshFollowedSet(): Promise<void> {
    const { getFollowItems } = await import('../../lists/follows');
    this.followedSet = new Set(getFollowItems().map(item => item.pubkey));
  }

  /**
   * Fetch follow packs for the onboarding suggestion step.
   *
   * Documented architecture exception: direct NostrTransport access — the
   * wizard runs PRE-LOGIN, before modules initialize (modules activate on
   * user:login). Do NOT add further direct transport calls here.
   */
  private async fetchFollowPacks(): Promise<void> {
    try {
      const { NostrTransport } = await import(
        '../../services/transport/NostrTransport'
      );
      const { RelayConfig } = await import('../../services/RelayConfig');
      const transport = NostrTransport.getInstance();
      const relays = RelayConfig.getInstance().getAggregatorRelays();

      const events = await transport.fetch(
        relays,
        [{ kinds: [39089], limit: 50 }],
        8000,
        false,
        'AccountSetup'
      );

      this.followPacks = filterFollowPacks(
        events.map(e => parseFollowPackEvent(e))
      );

      this.followPacksLoaded = true;

      // Pack naddrs for the detail URLs (encode once, not per click).
      const { encodeNaddr } = await import('../../services/NostrToolsAdapter');
      this.packNaddrs = this.followPacks.map(pack =>
        encodeNaddr({
          kind: 39089,
          pubkey: pack.authorPubkey,
          identifier: pack.id,
        })
      );
    } catch {
      this.followPacksLoaded = true;
      this.followPacks = [];
      this.packNaddrs = [];
    }
  }

  /**
   * Open the deep-linked pack (URL param) once the pack list has loaded
   * (docs/todos/wizard-step-urls.md). Matched by pubkey + d-tag (the naddr
   * encodes both; event ids may differ between duplicate pack events).
   * Returns true when the pack was found and the detail view replaced the
   * grid; false → caller renders the grid (unknown/malformed naddr = silent
   * fallback, same as the main view's pack-not-found path).
   */
  private async maybeOpenPendingPack(): Promise<boolean> {
    const naddr = this.pendingPackNaddr;
    if (!naddr) return false;
    this.pendingPackNaddr = null;
    if (this.steps[this.currentStepIndex]?.id !== 'follow-packs') return false;

    try {
      const { decodeNip19 } = await import('../../services/NostrToolsAdapter');
      const decoded = decodeNip19(naddr);
      if (decoded.type !== 'naddr') return false;
      const { kind, pubkey, identifier } = decoded.data as {
        kind: number;
        pubkey: string;
        identifier: string;
      };
      const index = this.followPacks.findIndex(
        pack => pack.authorPubkey === pubkey && pack.id === identifier
      );
      if (kind !== 39089 || index === -1) return false;

      this.followPackView = 'detail';
      this.selectedPackIndex = index;
      this.renderCurrentStep();
      return true;
    } catch {
      return false;
    }
  }

  // ─── Lightning Step ──────────────────────────────────────

  private createLightningStep(): WizardStep {
    let redeemInProgress = false;

    return {
      id: 'lightning',
      title: _('Wallet'),
      required: true,
      render: () => {
        const el = document.createElement('div');
        this.renderStepHeader(
          el,
          _('Lightning Wallet'),
          _(
            'Set up a Lightning wallet to send and receive Bitcoin tips (Zaps) on Nostr. This is optional, you can set it up later in Settings.'
          )
        );

        // Already configured?
        if (this.profileData.lud16) {
          const done = document.createElement('div');
          done.className = 'wizard-lightning-done';
          done.innerHTML = `
            <p class="wizard-intro">${_('Lightning address configured: <strong>%s</strong>', escapeHtml(this.profileData.lud16))}</p>
          `;
          el.appendChild(done);
          return el;
        }

        // Step 1: Open Rizful
        const openSection = document.createElement('div');
        openSection.className = 'wizard-lightning-section';
        openSection.innerHTML = `
          <p><strong>${_('How it works:')}</strong></p>
          <ol class="wizard-lightning-steps">
            <li>${_('Open <a href="https://rizful.com" target="_blank" rel="noopener">rizful.com</a>')}</li>
            <li>${_('Create an account at <a href="https://rizful.com/create-account" target="_blank" rel="noopener">rizful.com/create-account</a>')}</li>
            <li>${_('Wait for the confirmation email and click "Verify your account" in it')}</li>
            <li>${_('You\'ll land on the Rizful verification page. Confirm by clicking "Verify Account" there')}</li>
            <li>${_('Come back here and click the "Open Rizful" button below')}</li>
          </ol>
          <button class="btn-v2 btn-v2--filled" data-action="open-rizful">${_('Open Rizful')}</button>
        `;
        el.appendChild(openSection);

        openSection
          .querySelector('[data-action="open-rizful"]')
          ?.addEventListener('click', async () => {
            try {
              const { PlatformService } = await import(
                '../../services/PlatformService'
              );
              const _p = PlatformService.getInstance();
              if (_p.isElectron) {
                await window.electronAPI!.openExternal(
                  'https://rizful.com/nostr_onboarding_auth_token/get_token'
                );
              } else {
                window.open(
                  'https://rizful.com/nostr_onboarding_auth_token/get_token',
                  '_blank',
                  'noopener,noreferrer'
                );
              }
            } catch {
              ToastService.show(_('Could not open browser'), 'error');
            }
          });

        // Step 2: Enter code
        const codeSection = document.createElement('div');
        codeSection.className = 'wizard-lightning-section';
        codeSection.innerHTML = `
          <p><strong>${_('Step 2:')}</strong> ${_('Paste your one-time code from Rizful below.')}</p>
          <div class="wizard-relay-add">
            <input type="text" class="input" id="wizard-rizful-code" placeholder="${_('Paste one-time code')}" />
            <button class="btn-v2 btn-v2--filled" data-action="redeem-code">${_('Connect')}</button>
          </div>
          <div class="wizard-lightning-status" data-lightning-status></div>
        `;
        el.appendChild(codeSection);

        const redeemBtn = codeSection.querySelector(
          '[data-action="redeem-code"]'
        ) as HTMLButtonElement;
        const statusEl = codeSection.querySelector(
          '[data-lightning-status]'
        ) as HTMLElement;

        redeemBtn?.addEventListener('click', async () => {
          if (redeemInProgress) return;

          const codeInput = codeSection.querySelector(
            '#wizard-rizful-code'
          ) as HTMLInputElement;
          const code = codeInput?.value.trim();
          if (!code) {
            ToastService.show(_('Please enter a code'), 'error');
            return;
          }

          const user = this.authService.getCurrentUser();
          if (!user) {
            ToastService.show(_('Not logged in'), 'error');
            return;
          }

          redeemInProgress = true;
          redeemBtn.disabled = true;
          redeemBtn.textContent = _('Connecting...');
          statusEl.textContent = '';

          try {
            const response = await fetch(
              'https://rizful.com/nostr_onboarding_auth_token/post_for_secrets',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  secret_code: code,
                  nostr_public_key: user.pubkey,
                }),
              }
            );

            if (!response.ok) {
              throw new Error(`Request failed (${response.status})`);
            }

            const data = (await response.json()) as {
              nwc_uri: string;
              lightning_address: string;
              nostr_public_key: string;
            };

            // Save NWC URI via NWCService
            const { NWCService } = await import('../../services/NWCService');
            const nwcService = NWCService.getInstance();
            await nwcService.connect(data.nwc_uri);

            // Set lud16 in profile data
            this.profileData.lud16 = data.lightning_address;

            statusEl.innerHTML = _(
              'Connected! Your Lightning address: <strong>%s</strong>',
              escapeHtml(data.lightning_address)
            );
            statusEl.classList.add('wizard-lightning-status--success');
          } catch (error) {
            statusEl.textContent = _(
              'Failed: %s',
              error instanceof Error ? error.message : 'Unknown error'
            );
            statusEl.classList.add('wizard-lightning-status--error');
            redeemBtn.disabled = false;
            redeemBtn.textContent = _('Connect');
          } finally {
            redeemInProgress = false;
          }
        });

        return el;
      },
      validate: () => !!this.profileData.lud16,
      collect: () => {},
      confirmSkip: () => this.confirmSkipWallet(),
    };
  }

  private createDoneStep(): WizardStep {
    return {
      id: 'done',
      title: _('Done'),
      required: false,
      render: () => {
        const el = document.createElement('div');
        el.className = 'wizard-done';

        el.innerHTML = `
          <h1>${_("You're All Set!")}</h1>
          <div class="wizard-done-preview">
            <div class="wizard-done-avatar" style="background-image: url('${escapeCssUrl(this.profileData.picture || '')}')"></div>
            <h3>${escapeHtml(this.profileData.name || '')}</h3>
            <p class="wizard-done-username">@${escapeHtml(this.profileData.name || '')}</p>
            ${this.profileData.about ? `<p class="wizard-done-bio">${escapeHtml(this.profileData.about)}</p>` : ''}
            <p class="wizard-done-bio">${tn('%s relay', '%s relays', this.selectedRelays.length)}, ${tn('%s inbox relay', '%s inbox relays', this.inboxRelays.filter(r => r.selected).length)}</p>
            ${this.followedSet !== null && this.followedSet.size > 0 ? `<p class="wizard-done-bio">${tn('Following %s account', 'Following %s accounts', this.followedSet.size)}</p>` : ''}
            ${this.profileData.lud16 ? `<p class="wizard-done-bio">⚡ ${escapeHtml(this.profileData.lud16)}</p>` : ''}
          </div>
          <div class="wizard-nav l-row--split" style="border-top: none;">
            <button class="btn-v2 btn-v2--outline" data-wizard-action="prev"><</button>
            <button class="btn-v2 btn-v2--filled" data-wizard-action="finish"${this.publishing ? ' disabled' : ''}>
              <span data-finish-text>${_('Save & Go to Timeline')}</span>
              <span data-finish-spinner style="display: none;">${_('Publishing...')}</span>
            </button>
          </div>
        `;

        el.querySelector('[data-wizard-action="prev"]')?.addEventListener(
          'click',
          () => this.goToPreviousStep()
        );
        el.querySelector('[data-wizard-action="finish"]')?.addEventListener(
          'click',
          () => this.handleFinish()
        );

        return el;
      },
      validate: () => true,
      collect: () => {},
    };
  }

  // ─── Publish & Finish ──────────────────────────────────────

  private async handleFinish(): Promise<void> {
    if (this.publishing) return;
    this.publishing = true;

    const finishBtn = this.container?.querySelector(
      '[data-wizard-action="finish"]'
    ) as HTMLButtonElement;
    const finishText = this.container?.querySelector(
      '[data-finish-text]'
    ) as HTMLElement;
    const finishSpinner = this.container?.querySelector(
      '[data-finish-spinner]'
    ) as HTMLElement;

    if (finishBtn) finishBtn.disabled = true;
    if (finishText) finishText.style.display = 'none';
    if (finishSpinner) finishSpinner.style.display = 'inline';

    try {
      // 0. Final verification (the guarantee moment): both sets live-probed
      // RIGHT NOW, unreachable entries replaced (content: any reachable
      // pool relay; inbox: nip17Verified ∩ NIP-40 ∩ reachable — see
      // ensureVerifiedRelaySets). Only a fully offline device skips the
      // guarantee — the user gets an explicit warning then.
      this.updateFinishStatus(finishSpinner, _('Checking relays...'));
      const setsVerified = await this.ensureVerifiedRelaySets();
      if (!setsVerified || this.inboxRelays.length < 2) {
        ToastService.show(
          _(
            'Could not verify all relays. You can change them anytime under the start page → Settings.'
          ),
          'warning'
        );
      }

      // 1. Publish relay list (Kind-10002) FIRST — it adopts the wizard's
      // selection into RelayConfig (fresh accounts own an EMPTY relay
      // map), so the profile publish below actually has write relays.
      // The old profile-first order hit "No write relays configured"
      // on fresh accounts (user test 2026-12-08).
      this.updateFinishStatus(finishSpinner, _('Setting up relays...'));
      await this.publishRelayList();

      // 2. Publish profile (Kind-0)
      this.updateFinishStatus(finishSpinner, _('Publishing profile...'));
      const result = await (this.profileApi?.updateProfile(this.profileData) ??
        Promise.resolve(null));
      if (!result) {
        this.resetFinishButton(finishBtn, finishText, finishSpinner);
        return;
      }

      // 3. Publish DM inbox relay list (Kind-10050)
      this.updateFinishStatus(finishSpinner, _('Setting up DM inbox...'));
      await this.publishInboxRelayList();

      // 4. Follows — already applied live through the shared member-list
      // renderer (the per-account follows list is the single source of
      // truth; the wizard never staged follow state of its own). Relay
      // sync runs through the user's normal list-save flow.

      // Update ProfileService cache so profile is immediately available
      const currentPubkey = this.authService.getCurrentUser()?.pubkey;
      if (currentPubkey) {
        const cachedProfile: import('../../services/UserProfileService').UserProfile =
          { pubkey: currentPubkey, lastUpdated: Date.now() };
        if (this.profileData.name) cachedProfile.name = this.profileData.name;
        if (this.profileData.display_name)
          cachedProfile.display_name = this.profileData.display_name;
        if (this.profileData.picture)
          cachedProfile.picture = this.profileData.picture;
        if (this.profileData.about)
          cachedProfile.about = this.profileData.about;
        if (this.profileData.lud16)
          cachedProfile.lud16 = this.profileData.lud16;
        UserProfileService.getInstance().setCachedProfile(
          currentPubkey,
          cachedProfile
        );
      }

      // Done
      if (currentPubkey) {
        this.eventBus.emit('profile:updated', { pubkey: currentPubkey });
      }

      this.storage.remove(StorageKeys.NEEDS_PROFILE_SETUP);
      this.clearProgress();

      ToastService.show(_('Profile published!'), 'success');

      // Relay-Redundancy Guard net: wizard publishes may have gone to
      // still-connecting relays — re-evaluate now (suppressed while the
      // wizard was open; this is its post-finish settle point).
      const { noteRelaySetChanged } = await import(
        '../../services/relayRedundancy'
      );
      noteRelaySetChanged();

      this.destroy();
      this.router.navigate('/');
    } catch (error) {
      ToastService.show(_('Failed to publish: %s', String(error)), 'error');
      this.resetFinishButton(finishBtn, finishText, finishSpinner);
    }
  }

  private updateFinishStatus(spinner: HTMLElement | null, text: string): void {
    if (spinner) spinner.textContent = text;
  }

  private async publishRelayList(): Promise<void> {
    if (this.selectedRelays.length === 0) return;

    const user = this.authService.getCurrentUser();
    if (!user) return;

    const relayInfos: RelayInfo[] = this.selectedRelays.map(r => {
      const types: RelayType[] = [];
      if (r.read) types.push('read');
      if (r.write) types.push('write');
      return {
        url: r.url,
        types,
        isPaid: false,
        requiresAuth: false,
        isActive: true,
      };
    });

    const settingsApi =
      ModuleLoader.getInstance().getApi<SettingsModuleApi>('settings');
    const relayTags = settingsApi?.relayInfosToTags(relayInfos) ?? [];
    const unsignedEvent = {
      kind: 10002,
      created_at: Math.floor(Date.now() / 1000),
      tags: relayTags,
      content: '',
      pubkey: user.pubkey,
    };

    const signedEvent = await this.authService.signEvent(unsignedEvent);

    // Orchestrator emits via `publishEverywhere` so the fresh NIP-65 lands
    // on every reachable relay including aggregators — required for
    // discovery from any other client on the network.
    await settingsApi?.publishRelayList(relayInfos, signedEvent);

    // Replace RelayConfig with the user's chosen relays (clear defaults first)
    const { RelayConfig } = await import('../../services/RelayConfig');
    const relayConfig = RelayConfig.getInstance();
    relayConfig.clearRelays();
    relayInfos.forEach(r => relayConfig.addRelay(r));

    this.eventBus.emit('relays:updated');
  }

  private async publishInboxRelayList(): Promise<void> {
    const selected = this.inboxRelays.filter(r => r.selected);
    if (selected.length === 0) return;

    const user = this.authService.getCurrentUser();
    if (!user) return;

    const tags = selected.map(r => ['relay', r.url]);
    const unsignedEvent = {
      kind: 10050,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: '',
      pubkey: user.pubkey,
    };

    const signedEvent = await this.authService.signEvent(unsignedEvent);

    const { NostrTransport } = await import(
      '../../services/transport/NostrTransport'
    );
    const transport = NostrTransport.getInstance();
    // kind:10050 is discovery metadata — broadcast everywhere so other
    // NIP-17 senders can find this user's inbox-set from any relay.
    await transport.publishEverywhere(signedEvent);

    // Register inbox relays in RelayConfig so DMService can find them
    const { RelayConfig } = await import('../../services/RelayConfig');
    const relayConfig = RelayConfig.getInstance();
    selected.forEach(r =>
      relayConfig.addRelay({
        url: r.url,
        types: ['inbox'],
        isPaid: false,
        requiresAuth: true,
        isActive: true,
      })
    );
  }

  private resetFinishButton(
    btn: HTMLButtonElement | null,
    text: HTMLElement | null,
    spinner: HTMLElement | null
  ): void {
    this.publishing = false;
    if (btn) btn.disabled = false;
    if (text) text.style.display = 'inline';
    if (spinner) spinner.style.display = 'none';
  }

  /** Create a step header with heading and intro paragraph */
  private renderStepHeader(
    parent: HTMLElement,
    heading: string,
    intro: string
  ): void {
    const h = document.createElement('h2');
    h.textContent = heading;
    parent.appendChild(h);

    const p = document.createElement('p');
    p.className = 'wizard-intro';
    p.textContent = intro;
    parent.appendChild(p);
  }
}
