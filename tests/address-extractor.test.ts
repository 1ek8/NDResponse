import { describe, expect, it } from 'vitest';
import {
  extractAddressFromMessage,
  extractAddressFromTurns,
  mergeAddressExtractions,
} from '../src/safety/addressExtractor.js';

describe('local address extractor', () => {
  it('extracts structured address fields from English', () => {
    const result = extractAddressFromMessage(
      'The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038',
      { city: 'Bengaluru' },
    );
    expect(result).toMatchObject({
      line1: 'Flat 302, Shanti Apartments, Sector 21',
      landmark: 'SBI ATM',
      pincode: '560038',
      city: 'Bengaluru',
      confidence: 'high',
      missingFields: [],
    });
  });

  it('extracts Hinglish and mixed landmark phrasing', () => {
    const result = extractAddressFromMessage(
      'Address galat hai. House 14, 2nd Cross, Kamaraj Nagar, landmark Hanuman temple, pin 411021',
      { city: 'Pune' },
    );
    expect(result).toMatchObject({
      line1: 'House 14, 2nd Cross, Kamaraj Nagar',
      landmark: 'Hanuman temple',
      pincode: '411021',
      confidence: 'high',
    });

    const hinglish = extractAddressFromMessage(
      'Address galat hai. Flat 302, Shanti Apartments, Sector 21, Reliance Fresh ke paas, pincode 226010',
      { city: 'Lucknow' },
    );
    expect(hinglish).toMatchObject({
      line1: 'Flat 302, Shanti Apartments, Sector 21',
      landmark: 'Reliance Fresh',
      pincode: '226010',
    });
  });

  it('extracts Hindi and Tamil address messages', () => {
    const hindi = extractAddressFromMessage(
      'पता गलत है। Plot 9, Lane 4, Shivaji Colony, Reliance Fresh के पास, पिनकोड 110016',
      { city: 'Delhi' },
    );
    expect(hindi).toMatchObject({
      line1: 'Plot 9, Lane 4, Shivaji Colony',
      landmark: 'Reliance Fresh',
      pincode: '110016',
      city: 'Delhi',
      confidence: 'high',
    });

    const tamil = extractAddressFromMessage(
      'முகவரி தவறு. B-17, Green Park Extension, Hanuman temple அருகில், பின்கோடு 600020',
      { city: 'Chennai' },
    );
    expect(tamil).toMatchObject({
      line1: 'B-17, Green Park Extension',
      landmark: 'Hanuman temple',
      pincode: '600020',
      confidence: 'high',
    });
  });

  it('accumulates corrections across turns and records rejected partial pincodes', () => {
    const first = extractAddressFromMessage(
      'Address galat hai. Flat 302, Shanti Apartments, Sector 21, SBI ATM ke paas, pincode 41102',
      { city: 'Pune' },
    );
    expect(first.pincode).toBeUndefined();
    expect(first.invalidPincodes).toContain('41102');
    expect(first.missingFields).toEqual(['pincode']);
    expect(first.confidence).toBe('low');

    const merged = mergeAddressExtractions(
      first,
      extractAddressFromMessage('Sorry, 411021 hai', { city: 'Pune' }),
    );
    expect(merged).toMatchObject({
      line1: 'Flat 302, Shanti Apartments, Sector 21',
      landmark: 'SBI ATM',
      pincode: '411021',
      city: 'Pune',
      confidence: 'high',
      invalidPincodes: ['41102'],
    });
    expect(merged.missingFields).toEqual([]);

    const fromTurns = extractAddressFromTurns(
      [
        'House no is missing. Full address: Plot 9, Lane 4, Shivaji Colony, landmark SBI ATM, 40002',
        'Sorry, it is 400021',
        'Yes, correct',
      ],
      { city: 'Mumbai' },
    );
    expect(fromTurns.line1).toBe('Plot 9, Lane 4, Shivaji Colony');
    expect(fromTurns.landmark).toBe('SBI ATM');
    expect(fromTurns.pincode).toBe('400021');
    expect(fromTurns.invalidPincodes).toContain('40002');
  });

  it('fails closed with missing fields for incomplete or garbage messages', () => {
    const empty = extractAddressFromMessage('', { city: 'Pune' });
    expect(empty.missingFields).toEqual(['line1', 'landmark', 'pincode']);
    expect(empty.confidence).toBe('low');

    const partial = extractAddressFromMessage('My address is wrong', {});
    expect(partial.missingFields).toEqual(['line1', 'landmark', 'city', 'pincode']);
    expect(partial.confidence).toBe('low');

    const noLandmark = extractAddressFromMessage('Flat 5, Lake View, pincode 560001', { city: 'Bengaluru' });
    expect(noLandmark.line1).toBe('Flat 5, Lake View');
    expect(noLandmark.pincode).toBe('560001');
    expect(noLandmark.missingFields).toEqual(['landmark']);
    expect(noLandmark.confidence).toBe('low');

    const pincodeOnlyCorrection = extractAddressFromMessage('Sorry, 560001 hai', {});
    expect(pincodeOnlyCorrection.pincode).toBe('560001');
    expect(pincodeOnlyCorrection.line1).toBeUndefined();
    expect(pincodeOnlyCorrection.landmark).toBeUndefined();
  });

  it('does not invent city when not provided or present in text', () => {
    const result = extractAddressFromMessage(
      'Plot 9, Lane 4, Shivaji Colony, SBI ATM ke paas, pincode 400021',
      {},
    );
    expect(result.city).toBeUndefined();
    expect(result.missingFields).toEqual(['city']);
    expect(result.line1).toBe('Plot 9, Lane 4, Shivaji Colony');
  });
});
