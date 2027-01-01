// English labels for the pinned ETSI CAM and DENM schemas. In the DENM table,
// each detail is keyed by its enclosing cause and its numeric subcause code.
export const stationTypes: Readonly<Record<number, string>> = {
  0: 'Unknown station type', 1: 'Pedestrian', 2: 'Cyclist', 3: 'Moped', 4: 'Motorcycle',
  5: 'Passenger car', 6: 'Bus', 7: 'Light truck', 8: 'Heavy truck', 9: 'Trailer',
  10: 'Special vehicle', 11: 'Tram', 15: 'Roadside unit',
};

type EventLabels = { name: string; details?: Readonly<Record<number, string>>; qualify?: boolean };

export const roadEvents: Readonly<Record<number, EventLabels>> = {
  0: { name: 'Road event · Reserved code 0' },
  1: { name: 'Traffic conditions', details: {
    1: 'Increased traffic', 2: 'Traffic jam growing slowly', 3: 'Traffic jam growing',
    4: 'Traffic jam growing quickly', 5: 'Stopped traffic', 6: 'Traffic jam easing slowly',
    7: 'Traffic jam easing', 8: 'Traffic jam easing quickly',
  } },
  2: { name: 'Crash', details: {
    1: 'Multi-vehicle crash', 2: 'Serious crash', 3: 'Crash involving a truck', 4: 'Crash involving a bus',
    5: 'Crash involving hazardous materials', 6: 'Crash in the opposite lane', 7: 'Unsecured crash site',
    8: 'Crash assistance requested',
  } },
  3: { name: 'Roadworks', details: {
    1: 'Major roadworks', 2: 'Road marking work', 3: 'Slow-moving road maintenance',
    4: 'Short-term stationary roadworks', 5: 'Street cleaning', 6: 'Winter service',
  } },
  5: { name: 'Road impassable' },
  6: { name: 'Reduced road grip', details: {
    1: 'Heavy frost on road', 2: 'Fuel on road', 3: 'Mud on road', 4: 'Snow on road',
    5: 'Ice on road', 6: 'Black ice on road', 7: 'Oil on road', 8: 'Loose chippings',
    9: 'Sudden black ice', 10: 'Roads salted',
  } },
  7: { name: 'Aquaplaning risk' },
  9: { name: 'Road surface hazard', qualify: true, details: {
    1: 'Rockfall', 2: 'Earthquake damage', 3: 'Sewer collapse', 4: 'Subsidence',
    5: 'Snowdrifts', 6: 'Storm damage', 7: 'Burst pipe', 8: 'Volcanic eruption', 9: 'Falling ice',
  } },
  10: { name: 'Obstacle on the road', qualify: true, details: {
    1: 'Shed load', 2: 'Vehicle parts', 3: 'Tyre parts', 4: 'Large objects', 5: 'Fallen trees',
    6: 'Hubcaps', 7: 'Waiting vehicles',
  } },
  11: { name: 'Animals on the road', qualify: true, details: {
    1: 'Wild animals', 2: 'Herd', 3: 'Small animals', 4: 'Large animals',
  } },
  12: { name: 'People on the road', details: { 1: 'Children on the road', 2: 'Cyclist on the road', 3: 'Motorcyclist on the road' } },
  14: { name: 'Wrong-way driving', qualify: true, details: { 1: 'Wrong lane', 2: 'Wrong direction' } },
  15: { name: 'Rescue or recovery in progress', details: {
    1: 'Emergency vehicles present', 2: 'Rescue helicopter landing', 3: 'Police activity',
    4: 'Medical emergency', 5: 'Child abduction in progress',
  } },
  17: { name: 'Extreme weather', details: { 1: 'Strong winds', 2: 'Damaging hail', 3: 'Hurricane', 4: 'Thunderstorm', 5: 'Tornado', 6: 'Blizzard' } },
  18: { name: 'Reduced visibility', qualify: true, details: {
    1: 'Fog', 2: 'Smoke', 3: 'Heavy snowfall', 4: 'Heavy rain', 5: 'Heavy hail', 6: 'Low sun glare',
    7: 'Sandstorm', 8: 'Swarms of insects',
  } },
  19: { name: 'Precipitation', details: { 1: 'Heavy rain', 2: 'Heavy snowfall', 3: 'Soft hail' } },
  26: { name: 'Slow vehicle', qualify: true, details: {
    1: 'Maintenance vehicle', 2: 'Vehicles slowing to look at a crash', 3: 'Abnormal load',
    4: 'Abnormally wide load', 5: 'Convoy', 6: 'Snowplough', 7: 'De-icing', 8: 'Salting vehicle',
  } },
  27: { name: 'Dangerous end of queue', qualify: true, details: {
    1: 'Sudden queue', 2: 'Beyond a hill', 3: 'Around a bend', 4: 'In a tunnel',
  } },
  91: { name: 'Vehicle breakdown', qualify: true, details: {
    1: 'Out of fuel', 2: 'Low battery power', 3: 'Engine problem', 4: 'Transmission problem',
    5: 'Engine cooling problem', 6: 'Brake problem', 7: 'Steering problem', 8: 'Tyre puncture', 9: 'Tyre pressure problem',
  } },
  92: { name: 'After a crash', qualify: true, details: {
    1: 'No eCall triggered', 2: 'Manual eCall triggered', 3: 'Automatic eCall triggered',
    4: 'eCall triggered without cellular coverage',
  } },
  93: { name: 'Health problem', details: { 1: 'Blood sugar problem', 2: 'Heart problem' } },
  94: { name: 'Stationary vehicle', qualify: true, details: {
    1: 'Health problem', 2: 'Breakdown', 3: 'After a crash', 4: 'Public transport stop', 5: 'Carrying dangerous goods',
  } },
  95: { name: 'Emergency vehicle approaching', details: { 1: 'Emergency vehicle approaching', 2: 'Priority vehicle approaching' } },
  96: { name: 'Dangerous curve', details: {
    1: 'Dangerous left bend', 2: 'Dangerous right bend', 3: 'Series of dangerous bends',
    4: 'Dangerous bends starting left', 5: 'Dangerous bends starting right',
  } },
  97: { name: 'Collision risk', qualify: true, details: {
    1: 'Vehicles in line', 2: 'Crossing paths', 3: 'Side-by-side vehicles', 4: 'Vulnerable road user',
  } },
  98: { name: 'Traffic rule violation', details: { 1: 'Stop sign violation', 2: 'Traffic light violation', 3: 'Turning restriction violation' } },
  99: { name: 'Dangerous situation', qualify: true, details: {
    1: 'Emergency brake signal active', 2: 'Pre-crash system active', 3: 'Stability control active',
    4: 'Anti-lock braking active', 5: 'Automatic emergency braking active', 6: 'Brake warning active', 7: 'Collision warning active',
  } },
};

export const compass = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
