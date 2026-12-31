/**
 * The airport table's place lookups, round 7 of PR #764 (#731): ISO alpha-3
 * country codes, the Channel Islands and the Isle of Man as cities, Luang
 * Prabang's spellings and a few common airport names.
 */
import { describe, it, expect } from 'vitest';
import {
  countryCode, zoneForCity, zoneForCountry, airportCodeForCity, airportCodeForAlias,
} from '../../utils/airports.js';

describe('countryCode: ISO alpha-3', () => {
  it.each([
    ['LAO', 'LA'], ['THA', 'TH'], ['VNM', 'VN'], ['KHM', 'KH'], ['GBR', 'GB'], ['ARE', 'AE'], ['USA', 'US'], ['FRA', 'FR'],
    ['GGY', 'GG'], ['JEY', 'JE'], ['IMN', 'IM'], ['SGP', 'SG'], ['CHE', 'CH'], ['IRL', 'IE'],
  ])('%s is %s', (alpha3, alpha2) => {
    expect(countryCode(alpha3)).toBe(alpha2);
  });

  it('an alpha-3 code in lower case is not read as one (a city could be spelled so)', () => {
    expect(countryCode('lao')).toBeNull();
  });

  it('a zone from an alpha-3 country', () => {
    expect(zoneForCountry('LAO')).toBe('Asia/Vientiane');
    expect(zoneForCity('Vientiane', 'LAO')).toBe('Asia/Vientiane');
  });

  it('three letters that are no country stay unknown', () => {
    expect(countryCode('XYZ')).toBeNull();
  });
});

describe('the Channel Islands and the Isle of Man', () => {
  it.each([
    ['Guernsey', 'GG', 'Europe/Guernsey', 'GCI'],
    ['Jersey', 'JE', 'Europe/Jersey', 'JER'],
    ['Isle of Man', 'IM', 'Europe/Isle_of_Man', 'IOM'],
  ])('%s as a country or a city', (name, code, zone, airport) => {
    expect(countryCode(name)).toBe(code);
    expect(zoneForCountry(name)).toBe(zone);
    expect(zoneForCity(name)).toBe(zone);
    expect(zoneForCity(name, code)).toBe(zone);
    expect(airportCodeForCity(name)).toBe(airport);
  });

  it('Jersey in another country is not the island', () => {
    expect(zoneForCity('Jersey', 'US')).toBeNull();
  });
});

describe('Luang Prabang', () => {
  it.each(['Luang Prabang', 'Luangprabang', 'Louangphabang', 'Luang Phabang', 'LUANG PRABANG'])('%s finds LPQ and its zone', (city) => {
    expect(airportCodeForCity(city)).toBe('LPQ');
    expect(zoneForCity(city, 'LA')).toBe('Asia/Vientiane');
    expect(zoneForCity(city)).toBe('Asia/Vientiane');
  });
});

describe('airportCodeForAlias', () => {
  it.each([
    ['Heathrow', 'LHR'], ['heathrow airport', 'LHR'], ['Gatwick', 'LGW'], ['Stansted', 'STN'], ['Luton', 'LTN'],
    ['London City', 'LCY'], ['Suvarnabhumi', 'BKK'], ['Don Mueang', 'DMK'], ['Zayed International', 'AUH'],
    ['Abu Dhabi International Airport', 'AUH'], ['Tan Son Nhat', 'SGN'], ['Noi Bai', 'HAN'], ['Changi', 'SIN'],
    ['Changi Airport', 'SIN'],
  ])('%s is %s', (name, code) => {
    expect(airportCodeForAlias(name)).toBe(code);
  });

  it.each(['London', 'Abu Dhabi', 'Bangkok', 'Heathrow Express', '', null])('%s is no alias', (name) => {
    expect(airportCodeForAlias(name)).toBeNull();
  });
});

describe('aliasCodesPrinted', () => {
  it('the alias airports printed, in order, once each', async () => {
    const { aliasCodesPrinted } = await import('../../utils/airports.js');
    expect(aliasCodesPrinted('Depart Heathrow Airport 21:30, arrive Suvarnabhumi (BKK). Return to HEATHROW AIRPORT')).toEqual(['LHR', 'BKK']);
    expect(aliasCodesPrinted('London Heathrow airport then Changi(SIN)')).toEqual(['LHR', 'SIN']);
    // in prose, without "Airport" or a code bracket, a short name is not an airport (batch review)
    expect(aliasCodesPrinted('Depart Heathrow 21:30, arrive Suvarnabhumi')).toEqual([]);
    expect(aliasCodesPrinted('Parking at Gatwick is cheaper than Heathrow. Fly from Luton')).toEqual([]);
    expect(aliasCodesPrinted('Hotel near Changi Village and Luton Road')).toEqual([]);
    expect(aliasCodesPrinted('Nothing here')).toEqual([]);
    expect(aliasCodesPrinted(null)).toEqual([]);
  });
});

describe('the islands given with GB (batch review)', () => {
  it.each([
    ['Guernsey', 'Europe/Guernsey', 'GCI'], ['Jersey', 'Europe/Jersey', 'JER'],
    ['Alderney', 'Europe/Guernsey', 'ACI'], ['Isle of Man', 'Europe/Isle_of_Man', 'IOM'],
  ])('%s, GB is the island', (city, zone, code) => {
    expect(zoneForCity(city, 'GB')).toBe(zone);
    expect(zoneForCity(city, 'United Kingdom')).toBe(zone);
    expect(airportCodeForCity(city, 'GB')).toBe(code);
  });
});
