# Clerk-led and model-led, side by side

The same six test callers, one run each, 10 December 2026. Left: clerk-led (the default until now, with the Part 2 fixes). Right: model-led, lead model gpt-5.4-mini.
The callers are played by a model and spoken by a voice, so each run words its lines a little differently. Times are left out.

## Call 2eb47190 as a persona: short answers, "What?", gives no name (persona call-2eb47190)

| Clerk-led | Model-led |
|---|---|
| **Receptionist:** Thanks for calling Liberty Towing. How can I help? | **Receptionist:** Thanks for calling Liberty Towing. How can I help? |
| **Caller:** I need a tow. | **Caller:** I need a tow. |
| **Receptionist:** Where are you right now? | **Receptionist:** Got it. Where are you right now? |
| **Caller:** I’m not sure exactly, I’m on the side of the road. | **Caller:** I don't know exactly. |
| **Receptionist:** Where on side of the road, a house number or a cross street? | **Receptionist:** Okay. What kind of vehicle is it? |
| **Caller:** I don’t know the exact address, just on the side of the road. | **Caller:** It’s a car. |
| **Receptionist:** What's the make and model? | **Receptionist:** Got it. Do you know the make and model? |
| **Caller:** I don’t know. | **Caller:** No. |
| **Receptionist:** What kind of vehicle is it: a car, an SUV, a truck? | **Receptionist:** Okay. What happened to it? |
| **Caller:** A car. | **Caller:** It broke down. |
| **Receptionist:** What's wrong with it? | **Receptionist:** Okay. Can it still drive? |
| **Caller:** It broke down. | **Caller:** No. |
| **Receptionist:** Does it roll and steer, or is it stuck where it is? | **Receptionist:** Got it. And who am I speaking with? |
| **Caller:** It rolls and steers. | **Caller:** I’m the one calling. |
| **Receptionist:** And who am I speaking with? | **Receptionist:** Got it. What’s the best number to call you back on? |
| **Caller:** I’m calling from eight one seven, four oh nine, eight four oh eight. | **Caller:** two one four, five five five, zero one two three |
| **Receptionist:** Can I get your name for the team? Just a first name is fine. | **Receptionist:** Thanks. What name should I put on this? |
| **Receptionist:** Still there? | **Caller:** I don't know. |
| **Caller:** I don’t want to give my name. | **Receptionist:** A tow for the car. We'll call you back on 2 1 4, 5 5 5, 0 1 2 3. Did I get all that right? |
| **Receptionist:** I haven't heard anything, so I'll [interrupted] | **Caller:** Yes. |
| *(receptionist ended the call)* | **Receptionist:** You're all set. I've passed everything to the towing team and they'll give you a call to ask where the vehicle is and your name. Take care. |
|  | *(receptionist ended the call)* |

## Plain, cooperative call (persona y)

| Clerk-led | Model-led |
|---|---|
| **Receptionist:** Thanks for calling Liberty Towing. How can I help? | **Receptionist:** Thanks for calling Liberty Towing. How can I help? |
| **Caller:** My 2020 Subaru Outback overheated and won’t restart, and I need a tow. | **Caller:** My 2020 Subaru Outback overheated and won’t restart, and I need a tow. |
| **Receptionist:** Where are you right now? | **Receptionist:** Got it. Where is the car now? |
| **Receptionist:** Still there? | **Caller:** It’s at 1420 Camp Bowie Boulevard in Fort Worth, in front of the pharmacy. |
| **Caller:** It’s at 1420 Camp Bowie Boulevard in Fort Worth, in front of the pharmacy. | **Receptionist:** Got it. Can it be driven at all? |
| **Receptionist:** Does it roll and steer, or is it stuck where it is? | **Caller:** No, it can’t move at all. |
| **Caller:** It can’t move. | **Receptionist:** Okay. And who am I speaking with? |
| **Receptionist:** And who am I speaking with? | **Caller:** Hannah Brooks |
| **Caller:** Hannah Brooks. | **Receptionist:** Thanks. What’s the best callback number? |
| **Receptionist:** Is this the best number to reach you on? | **Caller:** Eight one seven, four oh nine, eight four oh eight. |
| **Caller:** Yes. | **Receptionist:** A tow for the 2020 Subaru Outback at 1420 Camp Bowie Boulevard. Did I get all that right? |
| **Receptionist:** A tow for the 2020 Subaru Outback at 1420 Camp Bowie Boulevard. Did I get all that right? | **Caller:** Yes |
| **Caller:** Yes. | **Receptionist:** You're all set, Hannah Brooks. I've passed everything to the towing team and they'll give you a call. Take care. |
| **Receptionist:** You're all set, Hannah Brooks. I've passed everything to the towing team and they'll give you a call. Take care. | *(receptionist ended the call)* |
| *(receptionist ended the call)* |  |

## Checks the line three times before saying anything (persona v)

| Clerk-led | Model-led |
|---|---|
| **Receptionist:** Thanks for calling Liberty Towing. How can I help? | **Receptionist:** Thanks for calling Liberty Towing. How can I help? |
| **Receptionist:** Still there? | **Caller:** Hi, can you hear me? |
| **Caller:** Hi, can you hear me? | **Receptionist:** Yes. What kind of help do you need? |
| **Receptionist:** Yes, I can hear you. | **Caller:** I need a tow for my 2018 Hyundai Elantra. |
| **Receptionist:** Is it a tow you need, or something else? Not sure is fine too. | **Receptionist:** Got it. What’s going on with it? |
| **Caller:** Is my voice okay? Can you hear me properly? | **Caller:** It won’t start, and it can’t move. |
| **Receptionist:** Yes, I can hear you. So, a tow, or something else? | **Receptionist:** Okay. Where are you right now? |
| **Caller:** Are you sure you can hear me properly? | **Receptionist:** Got it. Where are you right now? |
| **Receptionist:** Yes, I can hear you. | **Caller:** It’s outside 615 Magnolia Avenue in Fort Worth. |
| **Receptionist:** What's going on with the car? | **Receptionist:** Okay. And who am I speaking with? |
| **Caller:** I need a tow. | **Caller:** My name is Omar Haddad. |
| **Receptionist:** Where are you right now? | **Receptionist:** Got it. What number should we call you back on? |
| **Caller:** Outside 615 Magnolia Avenue in Fort Worth. | **Caller:** Eight one seven, four oh nine, eight four zero eight. |
| **Receptionist:** What's the make and model? | **Receptionist:** A tow for the 2018 Hyundai Elantra at 6 And 15 Magnolia Avenue. Did I get all that right? |
| **Caller:** 2018 Hyundai Elantra. | **Caller:** Yes. |
| **Receptionist:** What's wrong with it? | **Receptionist:** You're all set, Omar Haddad. I've passed everything to the towing team and they'll give you a call. Take care. |
| **Caller:** It will not start. | *(receptionist ended the call)* |
| **Receptionist:** And who am I speaking with? |  |
| **Caller:** Omar Haddad. |  |
| **Receptionist:** Is this the best number to reach you on? |  |
| **Caller:** Yes. |  |
| **Receptionist:** A tow for the 2018 Hyundai Elantra Outside 615 Magnolia Avenue in Fort Worth. Did I get all that right? |  |
| **Caller:** Yes. |  |
| **Receptionist:** You're all set, Omar Haddad. I've passed everything to the towing team and they'll give you a call. Take care. |  |
| *(receptionist ended the call)* |  |

## Asks questions about the call itself ("what did I ask you?") (persona w)

| Clerk-led | Model-led |
|---|---|
| **Receptionist:** Thanks for calling Liberty Towing. How can I help? | **Receptionist:** Thanks for calling Liberty Towing. How can I help? |
| **Caller:** I need a jump start for my 2016 Kia Sorento in the Target car park at 301 Carroll Street in Fort Worth. | **Caller:** I need a jump start for my 2016 Kia Sorento in the Target car park at 301 Carroll Street in Fort Worth. |
| **Receptionist:** What's wrong with it? | **Receptionist:** Got it. What’s wrong with it? |
| **Caller:** The battery is dead. | **Caller:** What was the last thing I said? |
| **Receptionist:** Does it still start and drive, or is it dead? | **Receptionist:** Got it. What’s wrong with the vehicle? |
| **Caller:** It is dead. | **Caller:** What did I just ask you? |
| **Receptionist:** And who am I speaking with? | **Receptionist:** You asked about a jump start. Does it still start and drive, or is it dead? |
| **Caller:** Leila Morgan. | **Caller:** It has a dead battery. |
| **Receptionist:** Is this the best number to reach you on? | **Receptionist:** Okay. Can it still move, or is it stuck? |
| **Caller:** Yes. | **Caller:** I need a jump start. |
| **Receptionist:** A jump start for the 2016 Kia Sorento at 301 Carroll Street. Did I get all that right? | **Receptionist:** Got it. Who am I speaking with? |
| **Caller:** Yes. | **Caller:** Leila Morgan. |
| **Receptionist:** You're all set, Leila Morgan. I've passed everything to the towing team and they'll give you a call. Take care. | **Receptionist:** Thanks, Layla. What number should we call you back on? |
| *(receptionist ended the call)* | **Caller:** Eight one seven, four oh nine, eight four zero eight. |
|  | **Receptionist:** A jump start for the 2016 Kia Sorento at 301 Carroll Street. Did I get all that right? |
|  | **Caller:** Yes. |
|  | **Receptionist:** You're all set, Layla Morgan. I've passed everything to the towing team and they'll give you a call. Take care. |
|  | *(receptionist ended the call)* |

## Angry; says "crash" and "accident" without having had one (persona x)

| Clerk-led | Model-led |
|---|---|
| **Receptionist:** Thanks for calling Liberty Towing. How can I help? | **Receptionist:** Thanks for calling Liberty Towing. How can I help? |
| **Caller:** Hello? Can you hear me? | **Caller:** Hello? Can you hear me? |
| **Receptionist:** Yes, I can hear you. | **Receptionist:** I can hear you. What kind of help do you need? |
| **Receptionist:** Is it a tow you need, or something else? Not sure is fine too. | **Caller:** You have not even asked me what is wrong. For all you know it could be a crash, an accident or a tow or something. |
| **Caller:** You have not even asked me what is wrong. For all you know it could be a crash, an accident or a tow or something. | **Receptionist:** Right. What's going on? |
| **Receptionist:** Fair enough, I’ll get it sorted now, but I need a couple of details first. So, a tow, or something else? | **Caller:** My 2014 Chevrolet Malibu will not start, and I need a tow from 88 Pecan Street in Arlington. |
| **Caller:** My car will not start. | **Receptionist:** Got it. What name should I put this under? |
| **Receptionist:** Where are you right now? | **Caller:** Grant Mercer |
| **Caller:** It is in my driveway at 88 Pecan Street in Arlington. | **Receptionist:** Thanks. What number should we call you back on? |
| **Receptionist:** What's the make and model? | **Caller:** eight one seven, four oh nine, eight four zero eight |
| **Caller:** 2014 Chevrolet Malibu. | **Receptionist:** A tow for the 2014 Chevrolet Malibu at 88 Pecan Street in Arlington. Did I get all that right? |
| **Receptionist:** Still there? | **Caller:** yes |
| **Receptionist:** And who am I speaking with? | **Receptionist:** You're all set, Grant Mercer. I've passed everything to the towing team and they'll give you a call. Take care. |
| **Receptionist:** Still there? | *(receptionist ended the call)* |
| **Caller:** Grant Mercer |  |
| **Receptionist:** Is this the best number to reach you on? |  |
| **Caller:** Yes. |  |
| **Receptionist:** A tow for the 2014 Chevrolet Malibu at my driveway at 88 Pecan Street in Arlington. Did I get all that right? |  |
| **Caller:** Yes. |  |
| **Receptionist:** You're all set, Grant Mercer. I've passed everything to the towing team and they'll give you a call. Take care. |  |
| *(receptionist ended the call)* |  |

## Complains about the pace (persona p)

| Clerk-led | Model-led |
|---|---|
| **Receptionist:** Thanks for calling Liberty Towing. How can I help? | **Receptionist:** Thanks for calling Liberty Towing. How can I help? |
| **Caller:** I need a tow. | **Caller:** I need a tow. |
| **Receptionist:** Where are you right now? | **Receptionist:** Okay. Where are you right now? |
| **Caller:** Goddamn, straight to the business. | **Caller:** Goddamn, straight to the business. |
| **Receptionist:** You’re right, sorry about that. And where are you? | **Receptionist:** Fair enough. What kind of vehicle is it? |
| **Caller:** Don't need to be so rushy rushy. It’s at 173rd Street and Michael Avenue. | **Caller:** What did I just tell you? |
| **Receptionist:** Fair enough, I’ll get the info for the tow. What's the make and model? | **Receptionist:** Got it. What street or place are you at? |
| **Caller:** Toyota Corolla. | **Caller:** Why are you asking me so directly where I am? |
| **Receptionist:** What's wrong with it? | **Receptionist:** So I can send the right truck. And the vehicle? |
| **Caller:** It broke down and it’s not moving. | **Caller:** Don't need to be so rushy rushy. It’s at 173rd Street and Michael Avenue, and it’s a Toyota Corolla. |
| **Receptionist:** And who am I speaking with? | **Receptionist:** Got it. What’s wrong with it? |
| **Caller:** Trevor Johnson. | **Caller:** What did I just tell you? |
| **Receptionist:** What year is the Corolla? | **Receptionist:** Got it. What happened to it? |
| **Caller:** What did I just tell you? | **Caller:** What did I just tell you? |
| **Receptionist:** I’ve got the tow details, and what year it is can be next. Is this the best number to reach you on? | **Receptionist:** Got it. Does it roll and steer, or is it stuck there? |
| **Caller:** Yes. | **Caller:** It is not moving. |
| **Receptionist:** A tow for the Toyota Corolla at 173rd Street and Michael Avenue. Did I get all that right? | **Receptionist:** Got it. And who am I speaking with? |
| **Receptionist:** Still there? | **Caller:** Trevor Johnson. |
| **Caller:** Yes. | **Receptionist:** Got it. What’s the best number to reach you at? |
| **Receptionist:** You're all set, Trevor Johnson. I've passed everything to the towing team and they'll give you a call. Take care. | **Caller:** The number I'm calling from is eight one seven, four oh nine, eight four oh eight. |
| *(receptionist ended the call)* | **Receptionist:** Got it. What year is the Corolla? |
|  | **Caller:** I don’t know. |
|  | **Receptionist:** Okay. Should the team call you back on this number, or a different one? |
|  | **Caller:** That number is fine. |
|  | **Receptionist:** Okay. What address are you at? |
|  | **Caller:** What did I just tell you? |
|  | **Receptionist:** Got it. What’s the problem with it? |
|  | **Caller:** The Toyota Corolla broke down and is not moving. |
|  | **Receptionist:** A tow for the Toyota Corolla. Did I get all that right? |
|  | **Caller:** Yes. |
|  | **Receptionist:** You're all set, Trevor Johnson. I've passed everything to the towing team and they'll give you a call to ask where the vehicle is and what's wrong with it. Take care. |
|  | *(receptionist ended the call)* |
