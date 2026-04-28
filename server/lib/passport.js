const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');
const axios = require('axios');
const User = require('../models/User');
const { client } = require('../../bot/index');

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
passport.use(
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      callbackURL: process.env.GOOGLE_CALLBACK_URL,
    },
    async (accessToken, refreshToken, profile, done) => {
      try {
        const email = profile.emails?.[0]?.value;
        if (!email) return done(null, false, { message: 'No email from Google' });

        let user = await User.findOne({ googleId: profile.id });

        if (!user) {
          user = await User.findOne({ email: email.toLowerCase() });
          if (user) {
            user.googleId = profile.id;
            user.lastLoginAt = new Date();
            await user.save();
            return done(null, user);
          }
        }

        if (user) {
          user.lastLoginAt = new Date();
          await user.save();
          return done(null, user);
        }

        let username = (profile.displayName || 'user').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 16);
        const taken = await User.findOne({ username });
        if (taken) {
          username = username.slice(0, 12) + '_' + Math.random().toString(36).slice(2, 6);
        }

        const newUser = await User.create({
          userId: uuidv4(),
          email: email.toLowerCase(),
          username,
          googleId: profile.id,
          authProvider: 'google',
          isEncryptionEnabled: false,
          lastLoginAt: new Date(),
        });

        const photoUrl = profile.photos?.[0]?.value;
        if (photoUrl) {
          try {
            const { data } = await axios.get(photoUrl, { responseType: 'arraybuffer', timeout: 10000 });
            const resized = await sharp(Buffer.from(data)).resize(256, 256, { fit: 'cover' }).webp().toBuffer();
            const channelId = process.env.DISCORD_AVATAR_CHANNEL_ID;
            const channel = await client.channels.fetch(channelId);
            const msg = await channel.send({ files: [{ attachment: resized, name: `avatar_${newUser.userId}.webp` }] });
            newUser.avatarMessageId = msg.id;
            await newUser.save();
          } catch {}
        }

        done(null, newUser);
      } catch (err) {
        done(err);
      }
    }
  )
);
}

module.exports = passport;
